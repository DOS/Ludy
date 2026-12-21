// SPDX-License-Identifier: AGPL-3.0-only
// The reminder panel of a meeting ("Soạn nhắc việc", Meetings #6055) mounted and clicked (#7504): the static test only renders it. Here the five things a click decides are pinned: a closed reply window (the
// one Hộp thư says, or one that ended on the clock) disables "Mở trong Hộp thư" and shows the reason; with several linked threads nothing is offered until one is picked and none is guessed; the handoff
// opens `/social/inbox?c=<thread>` with the text built from the one item; a browser that keeps nothing shows the failure and opens nothing; and Vy's words go when another item is picked.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IntlProvider } from 'use-intl';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { en } from '../src/i18n/messages/en.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const DEFAULT_LINKS = [
  { id: 'l1', meetingId: 'm1', kind: 'party', targetId: 'p1', label: 'Anh Nam', createdBy: 'u1', createdAt: '2026-11-11T08:00:00.000Z' },
];

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  params: { slug: 'acme' } as { slug?: unknown } | undefined,
  links: [] as Array<{ id: string; meetingId: string; kind: string; targetId: string; label: string; createdBy: string; createdAt: string }>,
  partyConversationCalls: [] as string[],
  conversationGetCalls: [] as string[],
  threads: [] as unknown[],
  details: {} as Record<string, unknown>,
  overdue: { meetingId: 'm1', items: [] as unknown[] },
  wording: { ai: 'used', words: { greeting: 'LỜI CHÀO CỦA VY', closing: 'LỜI KẾT CỦA VY' } } as unknown,
  wordingCalls: 0,
  wordingPromise: null as Promise<unknown> | null,
  handoffOk: true,
  handoffs: [] as Array<{ id: string; text: string }>,
  clearedHandoffs: [] as string[],
  navigated: [] as unknown[],
  navigateResult: null as (() => Promise<unknown>) | null,
  copyOk: true,
  copiedTexts: [] as string[],
  copyPromise: null as Promise<boolean> | null,
}));

vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useParams: () => state.params,
  useNavigate: () => (target: unknown) => {
    state.navigated.push(target);
    if (state.navigateResult) return state.navigateResult();
    return Promise.resolve();
  },
}));
vi.mock('../src/lib/auth.ts', () => ({ getConfig: () => ({ modules: ['kernel', 'crm', 'social', 'meetings'] }) }));
vi.mock('../src/lib/reply-handoff.ts', () => ({
  putReplyHandoff: (id: string, text: string) => {
    state.handoffs.push({ id, text });
    return state.handoffOk;
  },
  takeReplyHandoff: (id: string) => {
    state.clearedHandoffs.push(id);
    return null;
  },
}));
vi.mock('../src/lib/meeting-delivery-workbench.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/meeting-delivery-workbench.ts')>();
  return {
    ...actual,
    copyDeliveryText: (text: string) => {
      state.copiedTexts.push(text);
      if (state.copyPromise) return state.copyPromise;
      return Promise.resolve(state.copyOk);
    },
  };
});
vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.queryClient = new QC({ defaultOptions: { queries: { retryOnMount: false, retry: false }, mutations: { retry: false } } });
  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: { conversationId?: string; partyId?: string } }) => ({
            queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
            queryFn: async () => {
              const route = path.join('.');
              if (route === 'meetings.links.list') return state.links;
              if (route === 'crm.contacts.conversations') {
                state.partyConversationCalls.push(opts?.input?.partyId ?? '');
                return state.threads;
              }
              if (route === 'meetings.reminder.overdueItems') return state.overdue;
              if (route === 'conversations.get') {
                const id = opts?.input?.conversationId ?? '';
                state.conversationGetCalls.push(id);
                return state.details[id];
              }
              return {};
            },
          });
        }
        if (prop === 'call') {
          return async () => {
            if (path.join('.') === 'meetings.reminder.words') {
              state.wordingCalls += 1;
              if (state.wordingPromise) return state.wordingPromise;
              return state.wording;
            }
            return {};
          };
        }
        if (prop === 'key') return () => path;
        return makeApi([...path, prop]);
      },
    });
  return { orpc: makeApi([]), queryClient: state.queryClient, errorMessage: String };
});

// Install the scoped DOM before loading react-dom/client so React 19 enables input and change tracking on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingReminder, isWindowExpired } = await import('../src/components/meeting-reminder.tsx');

const thread = (id: string) => ({ id, kind: 'direct', status: 'new', channel: { connectionId: 'cc1', provider: 'zalo_oa', displayName: 'OA Cửa hàng' }, lastMessageAt: '2026-11-14T08:00:00.000Z' });
const detail = (id: string, reply: { allowed: boolean; reason: string | null }, replyWindowUntil: string | null = null) => ({
  conversation: { id, contact: { partyName: `Khách ${id}`, displayName: `Khách ${id}` }, channel: { displayName: 'OA Cửa hàng' }, replyWindowUntil },
  reply,
});
const OPEN = { allowed: true, reason: null };
const ITEMS = [
  { itemId: 'i1', title: 'Gửi báo giá đợt hai', dueOn: '2026-12-01' },
  { itemId: 'i2', title: 'Chuyển khoản tiền cọc', dueOn: '2026-11-20' },
];

const click = (node: FakeDomNode): void => {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
};
// React's updateOptions reads `selected`, so the change goes through the options, as the bank screens' tests do it.
const pick = (node: FakeDomNode, value: string): void => {
  for (const option of node.options) option.selected = option.value === value;
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
};
async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 100): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

describe('the reminder panel, clicked (#7504)', () => {
  const dom = createScopedDomHarness();

  beforeEach(() => {
    state.queryClient.clear();
    state.params = { slug: 'acme' };
    state.links = [...DEFAULT_LINKS];
    state.partyConversationCalls = [];
    state.conversationGetCalls = [];
    state.threads = [thread('t1')];
    state.details = { t1: detail('t1', OPEN) };
    state.overdue = { meetingId: 'm1', items: ITEMS };
    state.wording = { ai: 'used', words: { greeting: 'LỜI CHÀO CỦA VY', closing: 'LỜI KẾT CỦA VY' } };
    state.wordingCalls = 0;
    state.wordingPromise = null;
    state.handoffOk = true;
    state.handoffs = [];
    state.clearedHandoffs = [];
    state.navigated = [];
    state.navigateResult = null;
    state.copyOk = true;
    state.copiedTexts = [];
    state.copyPromise = null;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    setActiveLocale('vi');
    await dom.teardownScopedDom();
  });

  async function mount(): Promise<FakeDomNode> {
    const body = dom.installScopedDom();
    setActiveLocale('en');
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.queryClient}>
          <IntlProvider locale="en" messages={catalog('en')}>
            <MeetingReminder meetingId="m1" />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    await waitUntil(() => container.querySelector('[data-testid="meeting-reminder"]') !== null, 'the panel');
    return container;
  }
  const writeButtons = (root: FakeDomNode): FakeDomNode[] => root.querySelectorAll('[data-testid="meeting-reminder-write"]');
  const pickItem = async (root: FakeDomNode, index: number): Promise<void> => {
    await act(async () => {
      click(writeButtons(root)[index] as FakeDomNode);
    });
    await waitUntil(() => root.querySelector('[data-testid="meeting-reminder-draft"]') !== null, 'the draft');
  };
  const openButton = (root: FakeDomNode): FakeDomNode => root.querySelector('[data-testid="meeting-reminder-open"]') as FakeDomNode;
  const previewOf = (root: FakeDomNode): string => {
    // React 19 hands a new textarea its text as `defaultValue` and copies it to `value` only on a later render, so a mount nothing re-rendered yet is read from `defaultValue` (the fake DOM keeps no text child).
    const box = root.querySelector('textarea') as FakeDomNode & { defaultValue?: string };
    return box.value || box.defaultValue || box.textContent;
  };

  it('disables "Open in Inbox" and says the reason when the window is closed, whether Hộp thư says so or the clock does', async () => {
    state.details = { t1: detail('t1', { allowed: false, reason: 'window_closed_whatsapp' }) };
    const closed = await mount();
    await pickItem(closed, 0);
    await waitUntil(() => closed.querySelector('[data-testid="meeting-reminder-closed"]') !== null, 'the reason');
    expect(openButton(closed).disabled).toBe(true);
    expect(closed.querySelector('[data-testid="meeting-reminder-closed"]')?.textContent).toContain(en.conversations.replyBlocked.window_closed_whatsapp);
    await act(async () => {
      click(openButton(closed));
    });
    expect(state.navigated).toEqual([]);
    expect(state.handoffs).toEqual([]);

    await dom.teardownScopedDom();
    state.queryClient.clear();
    // Hộp thư still says the reply is allowed, but the window's own end has passed on the clock (a page left open).
    state.details = { t1: detail('t1', OPEN, new Date(Date.now() - 60_000).toISOString()) };
    const expired = await mount();
    await pickItem(expired, 0);
    await waitUntil(() => expired.querySelector('[data-testid="meeting-reminder-closed"]') !== null, 'the expired reason');
    expect(openButton(expired).disabled).toBe(true);
    expect(expired.querySelector('[data-testid="meeting-reminder-closed"]')?.textContent).toContain(en.conversations.replyBlocked.window_closed);
    expect(state.navigated).toEqual([]);
  });

  it('offers nothing with several linked threads until one is picked, and then opens that thread', async () => {
    state.threads = [thread('t1'), thread('t2')];
    state.details = { t1: detail('t1', OPEN), t2: detail('t2', OPEN) };
    const root = await mount();
    await pickItem(root, 0);
    const select = root.querySelector('select') as FakeDomNode;
    expect(select).not.toBeNull();
    // No thread is guessed: the button stays off and nothing is opened before the person picks.
    expect(select.value).toBe('');
    expect(openButton(root).disabled).toBe(true);
    await act(async () => {
      click(openButton(root));
    });
    expect(state.navigated).toEqual([]);
    await act(async () => {
      pick(select, 't2');
    });
    await waitUntil(() => !openButton(root).disabled, 'the button once a thread is picked');
    await act(async () => {
      click(openButton(root));
    });
    expect(state.navigated).toEqual([{ to: '/$slug/social/inbox', params: { slug: 'acme' }, search: { c: 't2' } }]);
    expect(state.handoffs).toHaveLength(1);
    expect(state.handoffs[0]?.id).toBe('t2');
  });

  it('opens /social/inbox?c=<thread> with the text built from the picked item only', async () => {
    const root = await mount();
    await pickItem(root, 1);
    await waitUntil(() => !openButton(root).disabled, 'the button');
    const text = previewOf(root);
    expect(text).toContain('Chuyển khoản tiền cọc');
    expect(text).toContain('20/11/2026');
    expect(text).not.toContain('Gửi báo giá đợt hai');
    await act(async () => {
      click(openButton(root));
    });
    expect(state.navigated).toEqual([{ to: '/$slug/social/inbox', params: { slug: 'acme' }, search: { c: 't1' } }]);
    // What waits for the reply box is the text of that one item, whatever the preview showed.
    expect(state.handoffs).toHaveLength(1);
    expect(state.handoffs[0]?.id).toBe('t1');
    expect(state.handoffs[0]?.text).toContain('Chuyển khoản tiền cọc');
    expect(state.handoffs[0]?.text).toContain('20/11/2026');
    expect(state.handoffs[0]?.text).not.toContain('Gửi báo giá đợt hai');
  });

  it('shows the failure and opens nothing when the browser keeps no text for the reply box', async () => {
    state.handoffOk = false;
    const root = await mount();
    await pickItem(root, 0);
    await waitUntil(() => !openButton(root).disabled, 'the button');
    await act(async () => {
      click(openButton(root));
    });
    await waitUntil(() => root.textContent.includes(en.meetings.reminder.storageFailed), 'the storage failure');
    expect(state.navigated).toEqual([]);
    expect(state.handoffs).toHaveLength(1);
  });

  it("clears Vy's words when another item is picked, back to the fixed words", async () => {
    const root = await mount();
    await pickItem(root, 0);
    await act(async () => {
      click(root.querySelector('[data-testid="meeting-reminder-vy"]') as FakeDomNode);
    });
    await waitUntil(() => previewOf(root).includes('LỜI CHÀO CỦA VY'), "Vy's greeting in the preview");
    expect(previewOf(root)).toContain('LỜI KẾT CỦA VY');
    expect(root.querySelector('[data-testid="meeting-reminder-vy-undo"]')).not.toBeNull();
    await act(async () => {
      click(writeButtons(root)[1] as FakeDomNode);
    });
    await waitUntil(() => previewOf(root).includes('Chuyển khoản tiền cọc'), 'the second item in the preview');
    expect(previewOf(root)).not.toContain('LỜI CHÀO CỦA VY');
    expect(previewOf(root)).not.toContain('LỜI KẾT CỦA VY');
    expect(root.querySelector('[data-testid="meeting-reminder-vy-undo"]')).toBeNull();
  });

  it('evaluates isWindowExpired fail-closed on malformed or elapsed deadlines and defers when absent', () => {
    const t = Date.parse('2026-12-19T10:00:00.000Z');
    expect(isWindowExpired(null, t)).toBe(false);
    expect(isWindowExpired(undefined, t)).toBe(false);
    expect(isWindowExpired('', t)).toBe(true);
    expect(isWindowExpired('not-a-date', t)).toBe(true);
    expect(isWindowExpired('2026-12-19T10:00:00.000Z', t)).toBe(true);
    expect(isWindowExpired('2026-12-19T10:00:00.001Z', t)).toBe(false);
    expect(isWindowExpired('2026-12-19T10:05:00.000Z', Number.NaN)).toBe(true);
  });

  it('gates conversations.get on an active draft and deduplicates linked partyIds (#10217)', async () => {
    state.links = [
      { id: 'l1', meetingId: 'm1', kind: 'party', targetId: 'p1', label: 'Anh Nam', createdBy: 'u1', createdAt: '2026-11-11T08:00:00.000Z' },
      { id: 'l2', meetingId: 'm1', kind: 'party', targetId: 'p1', label: 'Anh Nam (dup)', createdBy: 'u1', createdAt: '2026-11-11T08:05:00.000Z' },
      { id: 'l3', meetingId: 'm1', kind: 'deal', targetId: 'd1', label: 'Deal 1', createdBy: 'u1', createdAt: '2026-11-11T08:10:00.000Z' },
    ];
    state.threads = [thread('t1'), thread('t2')];
    state.details = { t1: detail('t1', OPEN), t2: detail('t2', OPEN) };

    const root = await mount();
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    });
    expect(state.partyConversationCalls).toEqual(['p1']);
    expect(state.conversationGetCalls).toEqual([]);

    await pickItem(root, 0);
    await waitUntil(() => state.conversationGetCalls.length === 2, 'thread details fetched once draft opens');
    expect(state.conversationGetCalls.slice().sort()).toEqual(['t1', 't2']);
  });

  it('fails closed when replyWindowUntil is malformed and never writes handoff storage (#10217)', async () => {
    state.details = { t1: detail('t1', OPEN, 'not-a-valid-date') };
    const root = await mount();
    await pickItem(root, 0);
    await waitUntil(() => root.querySelector('[data-testid="meeting-reminder-closed"]') !== null, 'malformed window closed notice');
    expect(openButton(root).disabled).toBe(true);
    expect(root.querySelector('[data-testid="meeting-reminder-closed"]')?.textContent).toContain(en.conversations.replyBlocked.window_closed);

    await act(async () => {
      click(openButton(root));
    });
    expect(state.handoffs).toEqual([]);
    expect(state.navigated).toEqual([]);
  });

  it('blocks handoff on click-time window expiry and disables automatically via expiry tick (#10217)', async () => {
    let fakeNow = Date.parse('2026-12-19T10:00:00.000Z');
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    state.details = { t1: detail('t1', OPEN, '2026-12-19T10:05:00.000Z') };

    const root = await mount();
    await pickItem(root, 0);
    await waitUntil(() => !openButton(root).disabled, 'open enabled before expiry');

    fakeNow = Date.parse('2026-12-19T10:05:01.000Z');
    await act(async () => {
      click(openButton(root));
    });
    expect(state.handoffs).toEqual([]);
    expect(state.navigated).toEqual([]);
    await waitUntil(() => root.querySelector('[data-testid="meeting-reminder-closed"]') !== null, 'closed after click-time expiry');
    expect(openButton(root).disabled).toBe(true);

    vi.restoreAllMocks();
    await dom.teardownScopedDom();
    state.queryClient.clear();
    state.details = { t1: detail('t1', OPEN, new Date(Date.now() + 300).toISOString()) };
    const timedRoot = await mount();
    await pickItem(timedRoot, 0);
    await waitUntil(() => !openButton(timedRoot).disabled, 'open enabled before expiry tick');
    await waitUntil(() => timedRoot.querySelector('[data-testid="meeting-reminder-closed"]') !== null, 'closed automatically via expiry tick', 500);
    expect(openButton(timedRoot).disabled).toBe(true);
    expect(state.handoffs).toEqual([]);
  });

  it('deduplicates rapid Vy wording clicks and falls back to WORDING.failed on unknown ai state (#10217)', async () => {
    const deferred = createDeferred<unknown>();
    state.wordingPromise = deferred.promise;

    const root = await mount();
    await pickItem(root, 0);
    const vyBtn = root.querySelector('[data-testid="meeting-reminder-vy"]') as FakeDomNode;

    await act(async () => {
      click(vyBtn);
      click(vyBtn);
    });
    expect(state.wordingCalls).toBe(1);
    expect(vyBtn.disabled).toBe(true);

    await act(async () => {
      click(vyBtn);
    });
    expect(state.wordingCalls).toBe(1);

    await act(async () => {
      deferred.resolve({ ai: 'unexpected_future_state', words: null });
    });
    await waitUntil(() => root.querySelector('[data-testid="meeting-reminder-vy-state"]') !== null, 'vy fallback state');
    expect(root.querySelector('[data-testid="meeting-reminder-vy-state"]')?.textContent).toBe(en.meetings.reminder.wording.failed);
    expect(vyBtn.disabled).toBe(false);

    state.wordingPromise = null;
    await act(async () => {
      click(vyBtn);
    });
    await waitUntil(() => previewOf(root).includes('LỜI CHÀO CỦA VY'), 'second Vy call succeeds after settle');
    expect(state.wordingCalls).toBe(2);
  });

  it('deduplicates rapid Open in Inbox clicks and unlocks when navigation rejects (#10217)', async () => {
    const navDeferred = createDeferred<void>();
    state.navigateResult = () => navDeferred.promise;

    const root = await mount();
    await pickItem(root, 0);
    await waitUntil(() => !openButton(root).disabled, 'open ready');

    await act(async () => {
      click(openButton(root));
      click(openButton(root));
    });
    expect(state.handoffs).toHaveLength(1);
    expect(state.navigated).toHaveLength(1);
    expect(openButton(root).disabled).toBe(true);

    await act(async () => {
      navDeferred.reject(new Error('navigation aborted'));
      await Promise.resolve();
    });
    await waitUntil(() => !openButton(root).disabled, 'open unlocked after rejected navigation');
    expect(state.clearedHandoffs).toEqual(['t1']);

    state.navigateResult = null;
    await act(async () => {
      click(openButton(root));
    });
    expect(state.handoffs).toHaveLength(2);
    expect(state.navigated).toHaveLength(2);
  });

  it('deduplicates rapid Copy draft clicks until clipboard settles (#10217)', async () => {
    const copyDeferred = createDeferred<boolean>();
    state.copyPromise = copyDeferred.promise;

    const root = await mount();
    await pickItem(root, 0);
    const copyBtn = root.querySelector('[data-testid="meeting-reminder-copy"]') as FakeDomNode;

    await act(async () => {
      click(copyBtn);
      click(copyBtn);
    });
    expect(state.copiedTexts).toHaveLength(1);
    expect(copyBtn.disabled).toBe(true);

    await act(async () => {
      copyDeferred.resolve(true);
    });
    await waitUntil(
      () => (root.querySelector('[data-testid="meeting-reminder-copy-status"]')?.textContent ?? '').includes(en.meetings.reminder.workbench.copied),
      'copy status updated',
    );
    expect(copyBtn.disabled).toBe(false);
  });

  it('blocks Open in Inbox and skips sessionStorage handoff when route slug is blank or missing (#10217)', async () => {
    state.params = { slug: '   ' };
    const root = await mount();
    await pickItem(root, 0);
    await waitUntil(() => state.conversationGetCalls.length === 1 && !root.textContent.includes(en.meetings.reminder.loading), 'detail loaded with blank slug');
    expect(openButton(root).disabled).toBe(true);

    await act(async () => {
      click(openButton(root));
    });
    expect(state.handoffs).toEqual([]);
    expect(state.navigated).toEqual([]);

    await dom.teardownScopedDom();
    state.queryClient.clear();
    state.conversationGetCalls = [];
    state.params = undefined;
    const missingRoot = await mount();
    await pickItem(missingRoot, 0);
    await waitUntil(() => state.conversationGetCalls.length === 1 && !missingRoot.textContent.includes(en.meetings.reminder.loading), 'detail loaded with missing slug');
    expect(openButton(missingRoot).disabled).toBe(true);

    await act(async () => {
      click(openButton(missingRoot));
    });
    expect(state.handoffs).toEqual([]);
    expect(state.navigated).toEqual([]);
  });

  it('clears storageFailed on thread switch, item switch, and Cancel (#10217)', async () => {
    state.threads = [thread('t1'), thread('t2')];
    state.details = { t1: detail('t1', OPEN), t2: detail('t2', OPEN) };
    state.handoffOk = false;

    const root = await mount();
    await pickItem(root, 0);
    const select = root.querySelector('select') as FakeDomNode;
    await act(async () => {
      pick(select, 't1');
    });
    await waitUntil(() => !openButton(root).disabled, 't1 ready');

    // Trigger storageFailed on t1, then switch thread to t2 -> error clears.
    await act(async () => {
      click(openButton(root));
    });
    await waitUntil(() => root.textContent.includes(en.meetings.reminder.storageFailed), 'storageFailed on t1');
    await act(async () => {
      pick(select, 't2');
    });
    expect(root.textContent).not.toContain(en.meetings.reminder.storageFailed);

    // Trigger storageFailed on item 0 / t2, then switch to item 1 -> error clears.
    await waitUntil(() => !openButton(root).disabled, 't2 ready');
    await act(async () => {
      click(openButton(root));
    });
    await waitUntil(() => root.textContent.includes(en.meetings.reminder.storageFailed), 'storageFailed on item 0');
    await act(async () => {
      click(writeButtons(root)[1] as FakeDomNode);
    });
    expect(root.textContent).not.toContain(en.meetings.reminder.storageFailed);

    // Trigger storageFailed on item 1, click Cancel, and reopen item 0 -> error clears.
    await waitUntil(() => !openButton(root).disabled, 'item 1 ready');
    await act(async () => {
      click(openButton(root));
    });
    await waitUntil(() => root.textContent.includes(en.meetings.reminder.storageFailed), 'storageFailed on item 1');
    await act(async () => {
      click(root.querySelector('[data-testid="meeting-reminder-cancel"]') as FakeDomNode);
    });
    expect(root.querySelector('[data-testid="meeting-reminder-draft"]')).toBeNull();
    await pickItem(root, 0);
    expect(root.textContent).not.toContain(en.meetings.reminder.storageFailed);
  });

  it('omits aria-live on the outer interactive draft container while keeping dedicated status regions (#10217)', async () => {
    const root = await mount();
    await pickItem(root, 0);
    const draftBox = root.querySelector('[data-testid="meeting-reminder-draft"]') as FakeDomNode;
    expect(draftBox.getAttribute('aria-live')).toBeNull();

    const copyStatus = root.querySelector('[data-testid="meeting-reminder-copy-status"]') as FakeDomNode;
    expect(copyStatus.getAttribute('role')).toBe('status');
    expect(copyStatus.getAttribute('aria-live')).toBe('polite');

    await act(async () => {
      click(root.querySelector('[data-testid="meeting-reminder-vy"]') as FakeDomNode);
    });
    await waitUntil(() => root.querySelector('[data-testid="meeting-reminder-vy-state"]') !== null, 'vy status');
    expect((root.querySelector('[data-testid="meeting-reminder-vy-state"]') as FakeDomNode).getAttribute('role')).toBe('status');

    await dom.teardownScopedDom();
    state.queryClient.clear();
    state.details = { t1: detail('t1', { allowed: false, reason: 'window_closed' }) };
    const closedRoot = await mount();
    await pickItem(closedRoot, 0);
    await waitUntil(() => closedRoot.querySelector('[data-testid="meeting-reminder-closed"]') !== null, 'closed status');
    expect((closedRoot.querySelector('[data-testid="meeting-reminder-closed"]') as FakeDomNode).getAttribute('role')).toBe('status');
  });
});
