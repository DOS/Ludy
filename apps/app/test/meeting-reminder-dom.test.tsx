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

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  threads: [] as unknown[],
  details: {} as Record<string, unknown>,
  overdue: { meetingId: 'm1', items: [] as unknown[] },
  wording: { ai: 'used', words: { greeting: 'LỜI CHÀO CỦA VY', closing: 'LỜI KẾT CỦA VY' } } as unknown,
  handoffOk: true,
  handoffs: [] as Array<{ id: string; text: string }>,
  navigated: [] as unknown[],
}));

vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useParams: () => ({ slug: 'acme' }),
  useNavigate: () => (target: unknown) => {
    state.navigated.push(target);
    return Promise.resolve();
  },
}));
vi.mock('../src/lib/auth.ts', () => ({ getConfig: () => ({ modules: ['kernel', 'crm', 'social', 'meetings'] }) }));
vi.mock('../src/lib/reply-handoff.ts', () => ({
  putReplyHandoff: (id: string, text: string) => {
    state.handoffs.push({ id, text });
    return state.handoffOk;
  },
  takeReplyHandoff: () => null,
}));
vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.queryClient = new QC({ defaultOptions: { queries: { retryOnMount: false, retry: false }, mutations: { retry: false } } });
  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: { conversationId?: string } }) => ({
            queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
            queryFn: async () => {
              const route = path.join('.');
              if (route === 'meetings.links.list') return [{ id: 'l1', meetingId: 'm1', kind: 'party', targetId: 'p1', label: 'Anh Nam', createdBy: 'u1', createdAt: '2026-11-11T08:00:00.000Z' }];
              if (route === 'crm.contacts.conversations') return state.threads;
              if (route === 'meetings.reminder.overdueItems') return state.overdue;
              if (route === 'conversations.get') return state.details[opts?.input?.conversationId ?? ''];
              return {};
            },
          });
        }
        if (prop === 'call') return async () => (path.join('.') === 'meetings.reminder.words' ? state.wording : {});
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

const { MeetingReminder } = await import('../src/components/meeting-reminder.tsx');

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
    state.threads = [thread('t1')];
    state.details = { t1: detail('t1', OPEN) };
    state.overdue = { meetingId: 'm1', items: ITEMS };
    state.wording = { ai: 'used', words: { greeting: 'LỜI CHÀO CỦA VY', closing: 'LỜI KẾT CỦA VY' } };
    state.handoffOk = true;
    state.handoffs = [];
    state.navigated = [];
  });

  afterEach(async () => {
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
    expect(state.navigated).toEqual([{ to: '/o/$slug/social/inbox', params: { slug: 'acme' }, search: { c: 't2' } }]);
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
    expect(state.navigated).toEqual([{ to: '/o/$slug/social/inbox', params: { slug: 'acme' }, search: { c: 't1' } }]);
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
});
