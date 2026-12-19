// SPDX-License-Identifier: AGPL-3.0-only
// "Khách đã trả lời thư theo dõi" (Meetings #6102): the recorder's panel under the follow-up button, rendered on the server with an answer given. It says how many recipients answered, lists each
// with the day and a link to the thread in Hộp thư (only when the Inbox app is installed), counts replies whose sender was not verified in one line, says the rule in one line when nobody has
// answered, never shows a reply text, and shows nothing before the answer is there or when no follow-up mail has gone out.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, useState, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FollowupReplies, FollowupReplyCheckAnswer, FollowupReplyStatus } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { PHONE_TARGET } from '../src/lib/touch-target.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type Deferred<T = unknown> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

type QueueItem = { value: unknown } | { error: unknown } | { deferred: Pick<Deferred<unknown>, 'promise'> };

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));
const modules = vi.hoisted(() => ({ installed: ['kernel', 'social'] as string[] }));
const harness = vi.hoisted(() => ({
  params: { slug: 'acme' } as { slug?: unknown } | undefined,
  statusCalls: [] as Array<unknown>,
  statusQueue: [] as QueueItem[],
  rpcCalls: [] as Array<{ route: string; input: unknown }>,
  rpcQueue: {} as Record<string, QueueItem[]>,
  copiedTexts: [] as string[],
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => harness.params,
    Link: ({
      children,
      to,
      params,
      search,
      className,
      'data-testid': testId,
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      search?: Record<string, string>;
      className?: string | undefined;
      'data-testid'?: string | undefined;
    }) =>
      createElement(
        'a',
        {
          href: `${to.replace(/\$(\w+)/g, (_match, name: string) => params?.[name] ?? '')}${search ? `?c=${search.c}` : ''}`,
          ...(className ? { className } : {}),
          ...(testId ? { 'data-testid': testId } : {}),
        },
        children,
      ),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => {
            const route = path.join('.');
            return {
              queryKey: options?.input === undefined ? path : [...path, options.input],
              queryFn: async () => {
                if (route === 'meetings.followup.replyStatus') {
                  harness.statusCalls.push(options?.input);
                  const next = harness.statusQueue.shift();
                  if (next && 'deferred' in next) return next.deferred.promise;
                  if (next && 'error' in next) throw next.error;
                  if (next && 'value' in next) return next.value;
                }
                throw new Error('not fetched');
              },
            };
          };
        }
        if (prop === 'call') {
          return async (input: unknown) => {
            const route = path.join('.');
            harness.rpcCalls.push({ route, input });
            const next = harness.rpcQueue[route]?.shift();
            if (next && 'deferred' in next) return next.deferred.promise;
            if (next && 'error' in next) throw next.error;
            if (next && 'value' in next) return next.value;
            throw new Error(`unexpected rpc call: ${route}`);
          };
        }
        if (prop === 'key' || prop === 'queryKey') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: client.current,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

vi.mock('../src/lib/org-modules.ts', async (importOriginal) => ({ ...(await importOriginal<object>()), installedModules: () => modules.installed }));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { FollowupRepliesPanel, MeetingFollowupReplies } = await import('../src/components/meeting-followup-replies.tsx');

const MEETING = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5b';
const MEETING_2 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5d';
const THREAD = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5c';
const ONE_REPLY: FollowupReplies = {
  meetingId: MEETING,
  recipients: [
    { address: 'lan@example.test', repliedAt: '2026-12-01T09:30:00.000Z', conversationId: THREAD },
    { address: 'minh@example.test', repliedAt: null, conversationId: null },
  ],
  unverified: 0,
  inboxAccess: true,
};

function panel(
  replies: FollowupReplies,
  locale: 'en' | 'vi' = 'en',
  extra?: { replyStatus?: FollowupReplyStatus; vyAnswer?: FollowupReplyCheckAnswer },
) {
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <FollowupRepliesPanel replies={replies} initialReplyStatus={extra?.replyStatus} initialVyAnswer={extra?.vyAnswer} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('MeetingFollowupReplies', () => {
  beforeEach(() => {
    client.current.clear();
    modules.installed = ['kernel', 'social'];
    harness.params = { slug: 'acme' };
    harness.statusCalls = [];
    harness.statusQueue = [];
    harness.rpcCalls = [];
    harness.rpcQueue = {};
    harness.copiedTexts = [];
  });

  it('says how many answered, lists each recipient with the day, and links only the answer to its Inbox thread', () => {
    const html = panel(ONE_REPLY);
    expect(html).toContain('Customers who answered the follow-up email');
    expect(html).toContain('1 of 2 recipients answered.');
    expect(html).toContain('lan@example.test');
    expect(html).toContain('minh@example.test');
    expect(html).toContain('Answered on');
    expect(html).toContain('No reply seen yet');
    expect(html).toContain(`href="/acme/social/inbox?c=${THREAD}"`);
    // The Link stand-in keeps only the href, so the links are counted by where they lead.
    expect(html.match(/href="\/acme\/social\/inbox/g)).toHaveLength(1);
    // Someone answered: the note about what is counted, not the rule for when nobody did.
    expect(html).toContain('Only mail from the exact address');
    expect(html).not.toContain('Ludy only sees replies sent to');
    expect(html).not.toContain('followup-replies-unverified');
  });

  it('is written in Vietnamese with the same facts', () => {
    const html = panel(ONE_REPLY, 'vi');
    expect(html).toContain('Khách đã trả lời thư theo dõi');
    expect(html).toContain('1 trong 2 người nhận đã trả lời.');
    expect(html).toContain('Chưa thấy trả lời');
    expect(html).toContain('Mở thư trả lời trong Hộp thư');
  });

  it('without the Inbox app the answer is shown and no link is made', () => {
    modules.installed = ['kernel'];
    const html = panel(ONE_REPLY);
    expect(html).toContain('Answered on');
    expect(html).not.toContain('/social/inbox');
  });

  it('when nobody answered it says in one line what Ludy can and cannot see, and counts replies whose sender was not verified', () => {
    const html = panel({ meetingId: MEETING, recipients: [{ address: 'lan@example.test', repliedAt: null, conversationId: null }], unverified: 2, inboxAccess: true });
    expect(html).toContain('0 of 1 recipients answered.');
    expect(html).toContain('Ludy only sees replies sent to the company');
    expect(html).toContain('straight to you is not seen');
    expect(html).toContain('2 replies could not be matched to a verified sender, so they are not counted.');
    expect(html).not.toContain('/social/inbox');
    expect(html).not.toContain('Only mail from the exact address');
  });

  it('says it cannot show who answered when the recorder may not read the Inbox, and lists no recipient or count', () => {
    for (const locale of ['en', 'vi'] as const) {
      const html = panel({ meetingId: MEETING, recipients: [{ address: 'lan@example.test', repliedAt: null, conversationId: null }], unverified: 0, inboxAccess: false }, locale);
      expect(html).toContain('followup-replies-no-access');
      expect(html).not.toContain('lan@example.test');
      expect(html).not.toContain('followup-replies-summary');
      expect(html).not.toContain('followup-replies-note');
    }
  });

  it('shows nothing before the answer is there', () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client.current}>
        <IntlProvider locale="en" messages={catalog('en')}>
          <MeetingFollowupReplies meetingId={MEETING} />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(html).toBe('');
  });

  it('has no dash in either language of its copy', () => {
    for (const locale of ['en', 'vi'] as const) {
      const html = panel({ ...ONE_REPLY, unverified: 1 }, locale);
      expect(html).not.toMatch(/[–—]/);
    }
  });

  it('shows Vy trigger when replies exist and enabled, autoDraftOff hint when disabled by org setting, and hides when AI off or no replies (#6299)', () => {
    const enabledHtml = panel(ONE_REPLY, 'en', { replyStatus: { meetingId: MEETING, enabled: true, reason: null } });
    expect(enabledHtml).toContain('followup-replies-vy-button');
    expect(enabledHtml).toContain('Ask Vy to check replies per action item');

    const autoDraftOffHtml = panel(ONE_REPLY, 'vi', { replyStatus: { meetingId: MEETING, enabled: false, reason: 'auto_draft_off' } });
    expect(autoDraftOffHtml).toContain('followup-replies-vy-auto-draft-off');
    expect(autoDraftOffHtml).not.toContain('followup-replies-vy-button');

    // The member's Vy right, a kill switch and a spent budget say why there is no button (#7197).
    for (const reason of ['forbidden', 'paused', 'budget'] as const) {
      const html = panel(ONE_REPLY, 'en', { replyStatus: { meetingId: MEETING, enabled: false, reason } });
      expect(html).toContain('followup-replies-vy-unavailable');
      expect(html).toContain(en.meetings.followupReplies.vy.unavailable[reason]);
      expect(html).not.toContain('followup-replies-vy-button');
    }

    const aiOffHtml = panel(ONE_REPLY, 'en', { replyStatus: { meetingId: MEETING, enabled: false, reason: 'off' } });
    expect(aiOffHtml).not.toContain('followup-replies-vy-button');
    expect(aiOffHtml).not.toContain('followup-replies-vy-auto-draft-off');
    expect(aiOffHtml).not.toContain('followup-replies-vy-unavailable');

    const noRepliesHtml = panel(
      { meetingId: MEETING, recipients: [{ address: 'lan@example.test', repliedAt: null, conversationId: null }], unverified: 0, inboxAccess: true },
      'en',
      { replyStatus: { meetingId: MEETING, enabled: true, reason: null } },
    );
    expect(noRepliesHtml).not.toContain('followup-replies-vy-button');
  });

  it('renders checked confirmed, disputed, and no_word items with verbatim quote and Inbox link in en and vi (#6299)', () => {
    const vyAnswer: FollowupReplyCheckAnswer = {
      state: 'checked',
      errorCode: null,
      dropped: 1,
      items: [
        {
          itemId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a01',
          title: 'Send final contract',
          status: 'confirmed',
          quote: 'Contract looks good, send it over.',
          address: 'lan@example.test',
          conversationId: THREAD,
          repliedAt: '2026-12-01T09:30:00.000Z',
        },
        {
          itemId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a02',
          title: 'Schedule delivery next Tuesday',
          status: 'disputed',
          quote: 'Please push delivery to Friday instead.',
          address: 'lan@example.test',
          conversationId: THREAD,
          repliedAt: '2026-12-01T09:30:00.000Z',
        },
        {
          itemId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a03',
          title: 'Confirm price appendix',
          status: 'no_word',
          quote: null,
          address: null,
          conversationId: null,
          repliedAt: null,
        },
      ],
    };
    const enHtml = panel(ONE_REPLY, 'en', { replyStatus: { meetingId: MEETING, enabled: true, reason: null }, vyAnswer });
    expect(enHtml).toContain('followup-replies-vy-results');
    expect(enHtml).toContain('Confirmed');
    expect(enHtml).toContain('Needs review');
    expect(enHtml).toContain('No word yet');
    expect(enHtml).toContain('Contract looks good, send it over.');
    expect(enHtml).toContain('Please push delivery to Friday instead.');
    expect(enHtml).toContain('Dropped 1 quote that did not match');
    expect(enHtml).toContain('followup-replies-vy-open');
    expect(enHtml).not.toMatch(/[–—]/);

    const viHtml = panel(ONE_REPLY, 'vi', { replyStatus: { meetingId: MEETING, enabled: true, reason: null }, vyAnswer });
    expect(viHtml).toContain('Khách xác nhận');
    expect(viHtml).toContain('Cần xem lại');
    expect(viHtml).toContain('Chưa nhắc tới');
    expect(viHtml).toContain('Đã bỏ qua 1 trích dẫn');
    expect(viHtml).not.toMatch(/[–—]/);
  });

  // #7509: the check reads the newest replies and the first 20 items; when the caps left some out the panel says so, and says nothing when they did not.
  it('says how many action items and replies the caps left out, and nothing when none was left out (#7509)', () => {
    const checked = (extra: Partial<FollowupReplyCheckAnswer>): FollowupReplyCheckAnswer => ({
      state: 'checked',
      errorCode: null,
      dropped: 0,
      items: [{ itemId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a03', title: 'Confirm price appendix', status: 'no_word', quote: null, address: null, conversationId: null, repliedAt: null }],
      ...extra,
    });
    const status = { replyStatus: { meetingId: MEETING, enabled: true, reason: null } } as const;
    const enHtml = panel(ONE_REPLY, 'en', { ...status, vyAnswer: checked({ itemsCut: 3, repliesCut: 2, mailsCut: 5 }) });
    expect(enHtml).toContain('followup-replies-vy-items-cut');
    expect(enHtml).toContain('3 more action items beyond the first 20 were not checked.');
    expect(enHtml).toContain('followup-replies-vy-replies-cut');
    expect(enHtml).toContain('2 older replies were not read');
    expect(enHtml).toContain('followup-replies-vy-mails-cut');
    expect(enHtml).toContain('5 older sent mails were not looked at');
    const viHtml = panel(ONE_REPLY, 'vi', { ...status, vyAnswer: checked({ itemsCut: 1, repliesCut: 4, mailsCut: 1 }) });
    expect(viHtml).toContain('Còn 1 việc sau 20 việc đầu chưa được đối chiếu.');
    expect(viHtml).toContain('Còn 4 thư cũ hơn chưa được đọc');
    expect(viHtml).toContain('Còn 1 thư đã gửi cũ hơn chưa được xem');
    expect(viHtml).not.toMatch(/[–—]/);
    const plain = panel(ONE_REPLY, 'en', { ...status, vyAnswer: checked({}) });
    expect(plain).toContain('followup-replies-vy-results');
    expect(plain).not.toContain('followup-replies-vy-items-cut');
    expect(plain).not.toContain('followup-replies-vy-replies-cut');
    expect(plain).not.toContain('followup-replies-vy-mails-cut');
    // The list is built without reading the text of the replies; the note says what the button does instead of denying that any text is read.
    expect(enHtml).toContain('only the button below');
    // The blind spots of the judging are said on the panel (#7597): the 1,500 characters read of a reply and a retraction that is not a reply to our mail.
    expect(enHtml).toContain('first 1,500 characters');
  });

  // #7634: a reply read only to its first 1,500 characters is said on the panel, with the results and with "nothing to check".
  it('says how many replies were read only in part, and nothing when none was', () => {
    const status = { replyStatus: { meetingId: MEETING, enabled: true, reason: null } } as const;
    const answer = (extra: Partial<FollowupReplyCheckAnswer>): FollowupReplyCheckAnswer => ({
      state: 'checked',
      errorCode: null,
      dropped: 0,
      items: [{ itemId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a03', title: 'Confirm price appendix', status: 'no_word', quote: null, address: null, conversationId: null, repliedAt: null }],
      ...extra,
    });
    // Under the real provider, so the number is formatted for the locale ("1,500" in English, "1.500" in Vietnamese).
    const panelIn = (locale: 'en' | 'vi', extra: { replyStatus: FollowupReplyStatus; vyAnswer: FollowupReplyCheckAnswer }) => {
      setActiveLocale(locale);
      return renderToStaticMarkup(
        <QueryClientProvider client={client.current}>
          <I18nProvider>
            <FollowupRepliesPanel replies={ONE_REPLY} initialReplyStatus={extra.replyStatus} initialVyAnswer={extra.vyAnswer} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    };
    const one = panelIn('en', { ...status, vyAnswer: answer({ repliesClipped: 1 }) });
    expect(one).toContain('followup-replies-vy-replies-clipped');
    expect(one).toContain('1 reply was read only to its first 1,500 characters');
    const many = panelIn('en', { ...status, vyAnswer: answer({ repliesClipped: 3 }) });
    expect(many).toContain('3 replies were read only to their first 1,500 characters');
    const vi = panelIn('vi', { ...status, vyAnswer: answer({ repliesClipped: 2 }) });
    expect(vi).toContain('2 thư chỉ được đọc 1.500 ký tự đầu');
    expect(vi).not.toMatch(/[–—]/);
    const none = panelIn('en', { ...status, vyAnswer: { state: 'none', errorCode: null, items: [], dropped: 0, repliesClipped: 1 } });
    expect(none).toContain('followup-replies-vy-replies-clipped');
    expect(panelIn('en', { ...status, vyAnswer: answer({}) })).not.toContain('followup-replies-vy-replies-clipped');
  });

  // #7511: "nothing to check" must not hide that the caps left something out.
  it('says what the caps left out also when there is nothing to check (#7511)', () => {
    const none: FollowupReplyCheckAnswer = { state: 'none', errorCode: null, items: [], dropped: 0, itemsCut: 2, repliesCut: 1, mailsCut: 3 };
    const status = { replyStatus: { meetingId: MEETING, enabled: true, reason: null } } as const;
    const html = panel(ONE_REPLY, 'en', { ...status, vyAnswer: none });
    expect(html).toContain('followup-replies-vy-none');
    expect(html).toContain('2 more action items beyond the first 20 were not checked.');
    expect(html).toContain('1 older reply was not read');
    expect(html).toContain('3 older sent mails were not looked at');
    const plain = panel(ONE_REPLY, 'en', { ...status, vyAnswer: { state: 'none', errorCode: null, items: [], dropped: 0 } });
    expect(plain).toContain('followup-replies-vy-none');
    expect(plain).not.toContain('followup-replies-vy-items-cut');
    expect(plain).not.toContain('followup-replies-vy-replies-cut');
  });

  it('keeps vi and en i18n keys matched for followupReplies and commands.meetings.followup', () => {
    const enCatalog = catalog('en') as { meetings: { followupReplies: Record<string, unknown> }; commands: { meetings: { followup: Record<string, unknown> } } };
    const viCatalog = catalog('vi') as { meetings: { followupReplies: Record<string, unknown> }; commands: { meetings: { followup: Record<string, unknown> } } };
    const flat = (obj: Record<string, unknown>, prefix = ''): string[] =>
      Object.entries(obj).flatMap(([k, v]) => (typeof v === 'object' && v !== null ? flat(v as Record<string, unknown>, `${prefix}${k}.`) : [`${prefix}${k}`])).sort();
    expect(flat(viCatalog.meetings.followupReplies)).toEqual(flat(enCatalog.meetings.followupReplies));
    expect(flat(viCatalog.commands.meetings.followup)).toEqual(flat(enCatalog.commands.meetings.followup));
  });
});

function deferred<T = unknown>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
}

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected a DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

describe('MeetingFollowupReplies mounted DOM hardening (#10203)', () => {
  let savedNavigator: PropertyDescriptor | undefined;
  const domHarness = createScopedDomHarness(() => {
    client.current.clear();
    modules.installed = ['kernel', 'social'];
    harness.params = { slug: 'acme' };
    harness.statusCalls = [];
    harness.statusQueue = [];
    harness.rpcCalls = [];
    harness.rpcQueue = {};
    harness.copiedTexts = [];
  });

  beforeEach(() => {
    savedNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          writeText: async (text: string) => {
            harness.copiedTexts.push(text);
          },
        },
      },
    });
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    if (savedNavigator) Object.defineProperty(globalThis, 'navigator', savedNavigator);
  });

  async function mount(node: ReactNode, locale: 'en' | 'vi' = 'en') {
    setActiveLocale(locale);
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={client.current}>
          <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
            {node}
          </IntlProvider>
        </QueryClientProvider>,
      );
      await flush();
    });
    return { container, root };
  }

  const ENABLED_STATUS: FollowupReplyStatus = { meetingId: MEETING, enabled: true, reason: null };
  const INITIAL_ANSWER: FollowupReplyCheckAnswer = {
    state: 'checked',
    errorCode: null,
    dropped: 0,
    items: [
      {
        itemId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a01',
        title: 'Initial contract item',
        status: 'confirmed',
        quote: 'Initial quote',
        address: 'lan@example.test',
        conversationId: THREAD,
        repliedAt: '2026-12-01T09:30:00.000Z',
      },
    ],
  };
  const FRESH_ANSWER: FollowupReplyCheckAnswer = {
    state: 'checked',
    errorCode: null,
    dropped: 0,
    items: [
      {
        itemId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a02',
        title: 'Fresh retried contract item',
        status: 'disputed',
        quote: 'Fresh quote after retry',
        address: 'lan@example.test',
        conversationId: THREAD,
        repliedAt: '2026-12-01T09:30:00.000Z',
      },
    ],
  };

  it('assigns unique per-instance aria-labelledby and heading IDs when two panels mount concurrently', async () => {
    const { container } = await mount(
      <div>
        <FollowupRepliesPanel replies={ONE_REPLY} initialReplyStatus={ENABLED_STATUS} />
        <FollowupRepliesPanel replies={{ ...ONE_REPLY, meetingId: MEETING_2 }} initialReplyStatus={{ meetingId: MEETING_2, enabled: true, reason: null }} />
      </div>,
    );

    const sections = container.querySelectorAll('section[data-testid="followup-replies"]');
    expect(sections).toHaveLength(2);
    const id0 = sections[0]?.getAttribute('aria-labelledby');
    const id1 = sections[1]?.getAttribute('aria-labelledby');
    expect(id0).toBeTruthy();
    expect(id1).toBeTruthy();
    expect(id0).not.toBe('followup-replies-title');
    expect(id1).not.toBe('followup-replies-title');
    expect(id0).not.toBe(id1);
    expect(sections[0]?.querySelector('h3')?.getAttribute('id')).toBe(id0);
    expect(sections[1]?.querySelector('h3')?.getAttribute('id')).toBe(id1);
  });

  it('locks rapid Vy double-clicks synchronously, overrides initialVyAnswer on fresh retry, and drops stale meeting responses', async () => {
    const firstCheck = deferred<FollowupReplyCheckAnswer>();
    const staleCheck = deferred<FollowupReplyCheckAnswer>();
    harness.rpcQueue['meetings.followup.replyCheck'] = [{ deferred: firstCheck }, { deferred: staleCheck }];

    function Harness() {
      const [currentReplies, setCurrentReplies] = useState<FollowupReplies>(ONE_REPLY);
      return (
        <div>
          <button
            type="button"
            data-testid="switch-meeting"
            onClick={() => setCurrentReplies({ ...ONE_REPLY, meetingId: MEETING_2 })}
          >
            Switch
          </button>
          <FollowupRepliesPanel
            replies={currentReplies}
            initialReplyStatus={{ meetingId: currentReplies.meetingId, enabled: true, reason: null }}
            initialVyAnswer={currentReplies.meetingId === MEETING ? INITIAL_ANSWER : undefined}
          />
        </div>
      );
    }

    const { container } = await mount(<Harness />);
    expect(container.textContent).toContain('Initial contract item');

    const vyBtn = container.querySelector('[data-testid="followup-replies-vy-button"]')!;
    expect(vyBtn.getAttribute('class')).toContain(PHONE_TARGET);

    // Two synchronous clicks in the same tick before React flushes disabled must fire exactly one RPC.
    await act(async () => {
      clickNode(vyBtn);
      clickNode(vyBtn);
      await flush();
    });
    expect(harness.rpcCalls).toEqual([{ route: 'meetings.followup.replyCheck', input: { meetingId: MEETING } }]);
    expect(container.querySelector('[data-testid="followup-replies-vy-button"]')?.disabled).toBe(true);

    // Resolving the retry must supersede initialVyAnswer cleanly.
    await act(async () => {
      firstCheck.resolve(FRESH_ANSWER);
      await flush();
    });
    expect(container.textContent).toContain('Fresh retried contract item');
    expect(container.textContent).toContain('Fresh quote after retry');
    expect(container.textContent).not.toContain('Initial contract item');

    // Start another check on MEETING, then switch to MEETING_2 before it resolves: stale result must be dropped.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="followup-replies-vy-button"]'));
      await flush();
    });
    expect(harness.rpcCalls).toHaveLength(2);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="switch-meeting"]'));
      await flush();
    });
    await act(async () => {
      staleCheck.resolve(INITIAL_ANSWER);
      await flush();
    });
    expect(container.querySelector('[data-testid="followup-replies-vy-results"]')).toBeNull();
    expect(container.textContent).not.toContain('Initial contract item');
  });

  it('suppresses stale vyAnswer on transport error with role="alert" and provides accessible locked retry on statusQuery error', async () => {
    harness.rpcQueue['meetings.followup.replyCheck'] = [{ error: new Error('RPC network down') }];

    const { container } = await mount(
      <FollowupRepliesPanel replies={ONE_REPLY} initialReplyStatus={ENABLED_STATUS} initialVyAnswer={INITIAL_ANSWER} />,
    );
    expect(container.querySelector('[data-testid="followup-replies-vy-results"]')).not.toBeNull();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="followup-replies-vy-button"]'));
      await flush();
    });
    expect(container.querySelector('[data-testid="followup-replies-vy-results"]')).toBeNull();
    const vyError = container.querySelector('[data-testid="followup-replies-vy-error"]');
    expect(vyError?.getAttribute('role')).toBe('alert');
    expect(vyError?.querySelectorAll('[role="alert"]')).toHaveLength(0);
    expect(vyError?.textContent).toContain('RPC network down');

    // Structured Vy failure also carries a single non-nested role="alert".
    await domHarness.teardownScopedDom();
    const failedMount = await mount(
      <FollowupRepliesPanel
        replies={ONE_REPLY}
        initialReplyStatus={ENABLED_STATUS}
        initialVyAnswer={{ state: 'failed', errorCode: 'FOLLOWUP_REPLY_TIMEOUT', items: [], dropped: 0 }}
      />,
    );
    const failedAlert = failedMount.container.querySelector('[data-testid="followup-replies-vy-error"]');
    expect(failedAlert?.getAttribute('role')).toBe('alert');
    expect(failedAlert?.querySelectorAll('[role="alert"]')).toHaveLength(0);
    expect(failedAlert?.textContent).toContain(en.meetings.followupReplies.vy.codes.FOLLOWUP_REPLY_TIMEOUT);

    // statusQuery.isError renders accessible alert + PHONE_TARGET locked retry button that recovers on refetch.
    await domHarness.teardownScopedDom();
    const retryDeferred = deferred<FollowupReplyStatus>();
    harness.statusQueue = [{ error: new Error('status endpoint 503') }, { deferred: retryDeferred }];
    const statusMount = await mount(<FollowupRepliesPanel replies={ONE_REPLY} />);
    const statusErr = statusMount.container.querySelector('[data-testid="followup-replies-status-error"]');
    expect(statusErr?.getAttribute('role')).toBe('alert');
    expect(statusErr?.querySelectorAll('[role="alert"]')).toHaveLength(0);
    expect(statusErr?.textContent).toContain('status endpoint 503');
    const retryBtn = statusMount.container.querySelector('[data-testid="followup-replies-status-retry"]')!;
    expect(retryBtn.getAttribute('class')).toContain(PHONE_TARGET);
    expect(retryBtn.textContent).toContain(en.meetings.followupReplies.vy.retry);
    expect(harness.statusCalls).toHaveLength(1);

    // Rapid double-click on retry button fires only one refetch.
    await act(async () => {
      clickNode(retryBtn);
      clickNode(retryBtn);
      await flush();
    });
    expect(harness.statusCalls).toHaveLength(2);

    await act(async () => {
      retryDeferred.resolve(ENABLED_STATUS);
      await flush();
    });
    expect(statusMount.container.querySelector('[data-testid="followup-replies-status-error"]')).toBeNull();
    expect(statusMount.container.querySelector('[data-testid="followup-replies-vy-button"]')).not.toBeNull();
  });

  it('omits Inbox links when route slug is undefined or blank, keeps AI-off tracking intact, and applies PHONE_TARGET when valid', async () => {
    for (const badParams of [undefined, {}, { slug: undefined }, { slug: '   ' }]) {
      harness.params = badParams;
      const { container } = await mount(
        <FollowupRepliesPanel
          replies={ONE_REPLY}
          initialReplyStatus={{ meetingId: MEETING, enabled: false, reason: 'off' }}
          initialVyAnswer={INITIAL_ANSWER}
        />,
      );
      expect(container.querySelector('[data-testid="followup-replies-open"]')).toBeNull();
      expect(container.querySelector('[data-testid="followup-replies-vy-open"]')).toBeNull();
      expect(container.querySelector('a')).toBeNull();
      expect(container.textContent).toContain('lan@example.test');
      expect(container.textContent).toContain('minh@example.test');
      expect(container.querySelector('[data-testid="followup-replies-vy-button"]')).toBeNull();
      await domHarness.teardownScopedDom();
    }

    // Also verify Vy item Inbox link omits broken href when Vy is enabled but slug is blank.
    harness.params = { slug: '  ' };
    const blankVy = await mount(
      <FollowupRepliesPanel replies={ONE_REPLY} initialReplyStatus={ENABLED_STATUS} initialVyAnswer={INITIAL_ANSWER} />,
    );
    expect(blankVy.container.querySelector('[data-testid="followup-replies-open"]')).toBeNull();
    expect(blankVy.container.querySelector('[data-testid="followup-replies-vy-open"]')).toBeNull();
    await domHarness.teardownScopedDom();

    // Valid slug renders both Inbox links with PHONE_TARGET and clean href.
    harness.params = { slug: 'acme' };
    const valid = await mount(
      <FollowupRepliesPanel replies={ONE_REPLY} initialReplyStatus={ENABLED_STATUS} initialVyAnswer={INITIAL_ANSWER} />,
    );
    const recipientLink = valid.container.querySelector('[data-testid="followup-replies-open"]');
    const vyLink = valid.container.querySelector('[data-testid="followup-replies-vy-open"]');
    expect(recipientLink?.getAttribute('href')).toBe(`/acme/social/inbox?c=${THREAD}`);
    expect(recipientLink?.getAttribute('class')).toContain(PHONE_TARGET);
    expect(vyLink?.getAttribute('href')).toBe(`/acme/social/inbox?c=${THREAD}`);
    expect(vyLink?.getAttribute('class')).toContain(PHONE_TARGET);
  });

  it('resets awaitingCopy and stranded recipientFilter when awaiting drops to 0, resets vyCopy on new Vy run, and ignores blank copy text', async () => {
    const nextVyDeferred = deferred<FollowupReplyCheckAnswer>();
    harness.rpcQueue['meetings.followup.replyCheck'] = [{ deferred: nextVyDeferred }];

    function LiveRefetchHarness() {
      const [currentReplies, setCurrentReplies] = useState<FollowupReplies>(ONE_REPLY);
      return (
        <div>
          <button
            type="button"
            data-testid="simulate-all-replied"
            onClick={() =>
              setCurrentReplies({
                ...ONE_REPLY,
                recipients: [
                  { address: 'lan@example.test', repliedAt: '2026-12-01T09:30:00.000Z', conversationId: THREAD },
                  { address: 'minh@example.test', repliedAt: '2026-12-02T10:00:00.000Z', conversationId: THREAD },
                ],
              })
            }
          >
            All replied
          </button>
          <FollowupRepliesPanel replies={currentReplies} initialReplyStatus={ENABLED_STATUS} initialVyAnswer={INITIAL_ANSWER} />
        </div>
      );
    }

    const { container } = await mount(<LiveRefetchHarness />);

    // Filter to Awaiting and copy awaiting checklist.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="followup-replies-filter-awaiting"]'));
      await flush();
    });
    expect(container.querySelectorAll('[data-testid="followup-replies-recipient"]')).toHaveLength(1);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="followup-replies-copy-awaiting"]'));
      await flush();
    });
    expect(container.querySelector('[data-testid="followup-replies-copy-awaiting-status"]')?.textContent).toContain(
      en.meetings.followupReplies.copyAwaitingCopied,
    );

    // Live refetch updates awaiting count to 0: copy button hides, stale copy status clears, and filter resets to 'all'.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="simulate-all-replied"]'));
      await flush();
    });
    expect(container.querySelector('[data-testid="followup-replies-copy-awaiting"]')).toBeNull();
    expect(container.querySelector('[data-testid="followup-replies-copy-awaiting-status"]')?.textContent).toBe('');
    expect(container.querySelectorAll('[data-testid="followup-replies-recipient"]')).toHaveLength(2);
    expect(container.querySelector('[data-testid="followup-replies-filter-all"]')?.getAttribute('aria-pressed')).toBe('true');

    // Explicit click on Awaiting (0) still shows empty state and Reset filter button.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="followup-replies-filter-awaiting"]'));
      await flush();
    });
    expect(container.querySelector('[data-testid="followup-replies-filter-empty"]')).not.toBeNull();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="followup-replies-filter-reset"]'));
      await flush();
    });
    expect(container.querySelectorAll('[data-testid="followup-replies-recipient"]')).toHaveLength(2);

    // Copy Vy summary -> status shown -> starting a new Vy check resets vyCopy cleanly.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="followup-replies-vy-copy"]'));
      await flush();
    });
    expect(container.querySelector('[data-testid="followup-replies-vy-copy-status"]')?.textContent).toContain(
      en.meetings.followupReplies.vy.copySummaryCopied,
    );
    await act(async () => {
      clickNode(container.querySelector('[data-testid="followup-replies-vy-button"]'));
      await flush();
    });
    await act(async () => {
      nextVyDeferred.resolve(FRESH_ANSWER);
      await flush();
    });
    expect(container.querySelector('[data-testid="followup-replies-vy-copy-status"]')?.textContent).toBe('');

    // Blank-sanitized copy text must not trigger clipboard writes or show copied status.
    await domHarness.teardownScopedDom();
    const blankMount = await mount(
      <FollowupRepliesPanel
        replies={{
          meetingId: MEETING,
          recipients: [
            { address: 'lan@example.test', repliedAt: '2026-12-01T09:30:00.000Z', conversationId: THREAD },
            { address: '\u202e\u0007', repliedAt: null, conversationId: null },
          ],
          unverified: 0,
          inboxAccess: true,
        }}
        initialReplyStatus={ENABLED_STATUS}
        initialVyAnswer={{
          state: 'checked',
          errorCode: null,
          dropped: 0,
          items: [
            {
              itemId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a09',
              title: '\u202e\u0007',
              status: 'no_word',
              quote: null,
              address: null,
              conversationId: null,
              repliedAt: null,
            },
          ],
        }}
      />,
    );
    await act(async () => {
      clickNode(blankMount.container.querySelector('[data-testid="followup-replies-copy-awaiting"]'));
      clickNode(blankMount.container.querySelector('[data-testid="followup-replies-vy-copy"]'));
      await flush();
    });
    expect(harness.copiedTexts).toHaveLength(0);
    expect(blankMount.container.querySelector('[data-testid="followup-replies-copy-awaiting-status"]')?.textContent).toBe('');
    expect(blankMount.container.querySelector('[data-testid="followup-replies-vy-copy-status"]')?.textContent).toBe('');
  });
});
