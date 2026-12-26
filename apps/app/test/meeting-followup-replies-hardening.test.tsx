// SPDX-License-Identifier: AGPL-3.0-only
// Hardening of the follow-up replies panel (#11720): an answer belongs to the org and meeting on screen, links are made only from a sound slug and thread id, a refused check asks the status again,
// text from outside is shown without hidden characters, one copy runs at a time, and a broken count or time is never shown.
import { MutationObserver, QueryClientProvider } from '@tanstack/react-query';
import { act, useState, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FollowupReplies, FollowupReplyCheckAnswer, FollowupReplyStatus } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type Deferred<T = unknown> = { promise: Promise<T>; resolve: (value: T) => void };
type QueueItem = { value: unknown } | { error: unknown } | { deferred: Pick<Deferred<unknown>, 'promise'> };

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));
const modules = vi.hoisted(() => ({ installed: ['kernel', 'social'] as string[] }));
const harness = vi.hoisted(() => ({
  params: { slug: 'acme' } as { slug?: unknown } | undefined,
  statusCalls: [] as Array<unknown>,
  statusQueue: [] as QueueItem[],
  rpcCalls: [] as Array<{ route: string; input: unknown }>,
  rpcQueue: {} as Record<string, QueueItem[]>,
  replies: null as unknown,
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
                if (route === 'meetings.followup.replies' && harness.replies !== null) return harness.replies;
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

const { FollowupRepliesPanel, MeetingFollowupReplies, followupCount, followupReplyText, followupThreadId, isTerminalFollowupError } = await import(
  '../src/components/meeting-followup-replies.tsx'
);
const { setCurrentOrg } = await import('../src/lib/http-fetch.ts');

const MEETING = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5b';
const MEETING_2 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5d';
const THREAD = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5c';
const AT = '2026-12-01T09:30:00.000Z';
const REPLIES: FollowupReplies = {
  meetingId: MEETING,
  recipients: [
    { address: 'lan@example.test', repliedAt: AT, conversationId: THREAD },
    { address: 'minh@example.test', repliedAt: null, conversationId: null },
  ],
  unverified: 0,
  inboxAccess: true,
};
const ENABLED: FollowupReplyStatus = { meetingId: MEETING, enabled: true, reason: null };
const CHECK = 'meetings.followup.replyCheck';
const answer = (title: string, extra: Partial<FollowupReplyCheckAnswer> = {}): FollowupReplyCheckAnswer => ({
  state: 'checked',
  errorCode: null,
  dropped: 0,
  items: [{ itemId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a01', title, status: 'confirmed', quote: 'Looks good.', address: 'lan@example.test', conversationId: THREAD, repliedAt: AT }],
  ...extra,
});

function deferred<T = unknown>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
}

describe('followup replies helpers (#11720)', () => {
  it('shows outside text on one line, NFC, without hidden characters', () => {
    expect(followupReplyText('Gia\u0301 \u202eok\u2069\u200b\ufe0f\u{E0041}\u{E0100}\u3164\ud800\u0007!')).toBe('Gi\u00e1 ok!');
    expect(followupReplyText('one\r\ntwo\u2028three\tfour')).toBe('one two three four');
    expect(followupReplyText('Đồng ý \u{1F44D}')).toBe('Đồng ý \u{1F44D}');
    expect(followupReplyText('\u200b\u202e')).toBe('');
    expect(followupReplyText(null)).toBe('');
  });

  it('takes only a thread id with no space, control or direction character', () => {
    expect(followupThreadId(THREAD)).toBe(THREAD);
    expect(followupThreadId(` ${THREAD} `)).toBe(THREAD);
    for (const bad of ['', '  ', 'a b', 'a\nb', 'a\u202eb', 'a\u0000b', null, 7]) expect(followupThreadId(bad)).toBeNull();
  });

  it('reads a count that is not a whole number above 0 as 0', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0, '3', undefined]) expect(followupCount(bad)).toBe(0);
    expect(followupCount(2.9)).toBe(2);
  });

  it('knows a terminal refusal by status or code, also inside another error, and survives a loop or a throwing field', () => {
    for (const status of [403, 404, 409, 422]) expect(isTerminalFollowupError({ status })).toBe(true);
    for (const code of ['AI_BUDGET_EXHAUSTED', 'AI_STOPPED', 'FOLLOWUP_REPLY_AUTO_DRAFT_OFF', 'FOLLOWUP_REPLY_NO_INBOX']) {
      expect(isTerminalFollowupError(new Error('x', { cause: { data: { code } } }))).toBe(true);
    }
    expect(isTerminalFollowupError({ status: 503, code: 'FOLLOWUP_REPLY_TIMEOUT' })).toBe(false);
    expect(isTerminalFollowupError(null)).toBe(false);
    const loop: { cause?: unknown } = {};
    loop.cause = loop;
    expect(isTerminalFollowupError(loop)).toBe(false);
    const throwing = Object.defineProperty({}, 'code', {
      get() {
        throw new Error('no');
      },
    });
    expect(isTerminalFollowupError(throwing)).toBe(false);
  });
});

describe('MeetingFollowupReplies hardening (#11720)', () => {
  let savedNavigator: PropertyDescriptor | undefined;
  let writeText: (text: string) => Promise<void>;
  let copied: string[] = [];
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    client.current.clear();
    harness.params = { slug: 'acme' };
    harness.statusCalls = [];
    harness.statusQueue = [];
    harness.rpcCalls = [];
    harness.rpcQueue = {};
    harness.replies = null;
    setCurrentOrg('acme');
    copied = [];
    writeText = async () => undefined;
    savedNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          writeText: (text: string) => {
            copied.push(text);
            return writeText(text);
          },
        },
      },
    });
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    vi.restoreAllMocks();
    setCurrentOrg(null);
    if (savedNavigator) Object.defineProperty(globalThis, 'navigator', savedNavigator);
  });

  async function mount(node: ReactNode) {
    setActiveLocale('en');
    const dom = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    dom.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={client.current}>
          <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
            {node}
          </IntlProvider>
        </QueryClientProvider>,
      );
      await flush();
    });
    const find = (id: string) => container.querySelector(`[data-testid="${id}"]`);
    const click = (...ids: string[]) =>
      act(async () => {
        for (const id of ids) {
          const target = find(id);
          if (!target) throw new Error(`no ${id}`);
          target.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        }
        await flush();
      });
    return { container, find, click };
  }

  it('shows nothing when the replies are of another meeting, and the panel when only the case of the id differs', async () => {
    harness.replies = { ...REPLIES, meetingId: MEETING_2 };
    const other = await mount(<MeetingFollowupReplies meetingId={MEETING} />);
    expect(other.find('followup-replies')).toBeNull();
    await domHarness.teardownScopedDom();
    client.current.clear();
    harness.replies = REPLIES;
    const same = await mount(<MeetingFollowupReplies meetingId={MEETING.toUpperCase()} />);
    expect(same.find('followup-replies')).not.toBeNull();
  });

  it('does not offer the check on the status of another meeting', async () => {
    harness.statusQueue = [{ value: { ...ENABLED, meetingId: MEETING_2 } }];
    const { find } = await mount(<FollowupRepliesPanel replies={REPLIES} />);
    expect(harness.statusCalls).toHaveLength(1);
    expect(find('followup-replies-vy-button')).toBeNull();
  });

  it('drops an answer asked for in another org and starts the panel clean', async () => {
    const late = deferred<FollowupReplyCheckAnswer>();
    harness.rpcQueue[CHECK] = [{ deferred: late }, { value: answer('Answer of the new org') }];
    function Switcher() {
      const [, setTick] = useState(0);
      return (
        <div>
          <button
            type="button"
            data-testid="switch-org"
            onClick={() => {
              setCurrentOrg('other');
              setTick((n) => n + 1);
            }}
          />
          <FollowupRepliesPanel replies={{ ...REPLIES }} initialReplyStatus={ENABLED} />
        </div>
      );
    }
    const { container, find, click } = await mount(<Switcher />);
    await click('followup-replies-vy-button');
    await click('switch-org');
    await act(async () => {
      late.resolve(answer('Answer of the old org'));
      await flush();
    });
    expect(container.textContent).not.toContain('Answer of the old org');
    expect(find('followup-replies-vy-results')).toBeNull();
    await click('followup-replies-vy-button');
    expect(container.textContent).toContain('Answer of the new org');
  });

  it('frees the check button when the start itself throws', async () => {
    vi.spyOn(MutationObserver.prototype, 'mutate').mockImplementationOnce(() => {
      throw new Error('could not start');
    });
    harness.rpcQueue[CHECK] = [{ value: answer('Second try') }];
    const { container, find, click } = await mount(<FollowupRepliesPanel replies={REPLIES} initialReplyStatus={ENABLED} />);
    await click('followup-replies-vy-button');
    expect(find('followup-replies-vy-error')?.textContent).toContain('could not start');
    await click('followup-replies-vy-button');
    expect(container.textContent).toContain('Second try');
  });

  it('asks the status again after a terminal refusal, and not after a passing fault', async () => {
    const cases: Array<{ result: QueueItem; calls: number }> = [
      { result: { error: Object.assign(new Error('spent'), { data: { code: 'AI_BUDGET_EXHAUSTED' } }) }, calls: 2 },
      { result: { error: Object.assign(new Error('no right'), { status: 403 }) }, calls: 2 },
      { result: { value: { state: 'failed', errorCode: 'AI_STOPPED', items: [], dropped: 0 } }, calls: 2 },
      { result: { error: Object.assign(new Error('down'), { status: 503 }) }, calls: 1 },
      { result: { value: { state: 'failed', errorCode: 'FOLLOWUP_REPLY_TIMEOUT', items: [], dropped: 0 } }, calls: 1 },
    ];
    for (const { result, calls } of cases) {
      client.current.clear();
      harness.statusCalls = [];
      harness.statusQueue = [{ value: ENABLED }, { value: { meetingId: MEETING, enabled: false, reason: 'budget' } }];
      harness.rpcQueue[CHECK] = [result];
      const { find, click } = await mount(<FollowupRepliesPanel replies={REPLIES} />);
      await click('followup-replies-vy-button');
      await act(flush);
      expect(harness.statusCalls).toHaveLength(calls);
      expect(find('followup-replies-vy-button') === null).toBe(calls === 2);
      // The reason stays on screen also when the button is gone.
      expect(find('followup-replies-vy-error')?.getAttribute('role')).toBe('alert');
      await domHarness.teardownScopedDom();
    }
  });

  it('makes no Inbox link from an unsound slug or thread id', async () => {
    for (const slug of ['../evil', 'a/b', '-acme', 'ac\u202eme', 'a'.repeat(64)]) {
      harness.params = { slug };
      const { container } = await mount(<FollowupRepliesPanel replies={REPLIES} initialReplyStatus={ENABLED} initialVyAnswer={answer('Item')} />);
      expect(container.querySelector('a')).toBeNull();
      await domHarness.teardownScopedDom();
    }
    harness.params = { slug: 'acme' };
    const { container } = await mount(
      <FollowupRepliesPanel replies={{ ...REPLIES, recipients: [{ address: 'lan@example.test', repliedAt: AT, conversationId: 'a\u202eb' }] }} initialReplyStatus={ENABLED} />,
    );
    expect(container.querySelector('a')).toBeNull();
  });

  it('shows addresses, titles and quotes without hidden characters, and lists the same address twice', async () => {
    const vyAnswer = answer('Send\u202e the\u200b contract');
    vyAnswer.items[0]!.quote = 'Fine\u{E0041}\nby me';
    vyAnswer.items[0]!.address = 'lan\u2066@example.test';
    const twice = { address: 'lan\u202e@example.test', repliedAt: AT, conversationId: THREAD };
    const { container, find } = await mount(
      <FollowupRepliesPanel replies={{ ...REPLIES, recipients: [twice, { ...twice }] }} initialReplyStatus={ENABLED} initialVyAnswer={vyAnswer} />,
    );
    expect(container.querySelectorAll('[data-testid="followup-replies-recipient"]')).toHaveLength(2);
    expect(find('followup-replies-vy-item')?.textContent).toContain('Send the contract');
    expect(find('followup-replies-vy-quote')?.textContent).toBe('Fine by me');
    expect(container.textContent).toContain('lan@example.test');
    expect(container.textContent).not.toMatch(/[\u200b\u202e\u2066]/u);
  });

  it('runs one copy at a time, and clears the feedback when its filter changes', async () => {
    const slow = deferred<void>();
    writeText = () => slow.promise;
    const { find, click } = await mount(<FollowupRepliesPanel replies={REPLIES} initialReplyStatus={ENABLED} initialVyAnswer={answer('Item')} />);
    await click('followup-replies-copy-awaiting', 'followup-replies-copy-awaiting', 'followup-replies-vy-copy', 'followup-replies-vy-copy');
    expect(copied).toHaveLength(2);
    await act(async () => {
      slow.resolve(undefined);
      await flush();
    });
    const texts = en.meetings.followupReplies;
    expect(find('followup-replies-copy-awaiting-status')?.textContent).toBe(texts.copyAwaitingCopied);
    expect(find('followup-replies-vy-copy-status')?.textContent).toBe(texts.vy.copySummaryCopied);

    await click('followup-replies-filter-awaiting');
    expect(find('followup-replies-copy-awaiting-status')?.textContent).toBe('');
    expect(find('followup-replies-vy-copy-status')?.textContent).toBe(texts.vy.copySummaryCopied);
    await click('followup-replies-vy-filter-confirmed');
    expect(find('followup-replies-vy-copy-status')?.textContent).toBe('');

    // The lock is free again.
    await click('followup-replies-copy-awaiting');
    expect(copied).toHaveLength(3);
  });

  it('never shows a broken count or time', async () => {
    const vyAnswer = answer('Item', { dropped: Number.NaN, itemsCut: Number.NaN, repliesCut: Number.POSITIVE_INFINITY, mailsCut: -2, repliesClipped: 0 });
    vyAnswer.items[0]!.repliedAt = 'soon';
    const { container, find } = await mount(
      <FollowupRepliesPanel
        replies={{ ...REPLIES, recipients: [...REPLIES.recipients, { address: 'hoa@example.test', repliedAt: '2026-13-45T99:00:00Z', conversationId: THREAD }], unverified: Number.NaN }}
        initialReplyStatus={ENABLED}
        initialVyAnswer={vyAnswer}
      />,
    );
    for (const id of ['unverified', 'vy-dropped', 'vy-items-cut', 'vy-replies-cut', 'vy-mails-cut', 'vy-replies-clipped']) expect(find(`followup-replies-${id}`)).toBeNull();
    expect(container.textContent).not.toMatch(/NaN|Infinity|Invalid Date|soon|[\u2013\u2014]/u);
    // The row says the same as the counts: a time that is not real is no reply.
    const row = container.querySelectorAll('[data-testid="followup-replies-recipient"]')[2];
    expect(row?.textContent).toContain(en.meetings.followupReplies.notYet);
    expect(row?.querySelector('a')).toBeNull();
  });
});
