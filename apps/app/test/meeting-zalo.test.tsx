// SPDX-License-Identifier: AGPL-3.0-only
// "Gửi qua Zalo" (Meetings B5, #3169, #10388): SSR and mounted DOM tests verifying Zalo direct thread deduplication,
// fail-closed reply-window expiry (render and click time), slug guarding, synchronous double-click lock and navigation unlock,
// allowlisted replyBlocked i18n lookup, delayed section visibility/focus polling attachment, deduplicated partyIds,
// cross-org remount isolation, stale storageFailed banner cleanup, and loading ARIA live region.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, useState, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionItemView } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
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

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  modules: ['kernel', 'crm', 'social', 'meetings'] as string[],
  params: { slug: 'acme' } as { slug?: unknown } | undefined,
  paramsThrow: false,
  linksByMeeting: {} as Record<string, unknown[]>,
  conversationsByParty: {} as Record<string, unknown[]>,
  detailsByConversation: {} as Record<string, unknown>,
  pendingConversations: new Set<string>(),
  partyConversationCalls: [] as string[],
  conversationGetCalls: [] as string[],
  handoffOk: true,
  handoffs: [] as Array<{ id: string; text: string }>,
  clearedHandoffs: [] as string[],
  navigated: [] as unknown[],
  navigateImpl: null as ((target: unknown) => Promise<unknown>) | null,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: { meetingId?: string; partyId?: string; conversationId?: string } }) => {
            const key = opts?.input !== undefined ? [...path, opts.input] : path;
            return {
              queryKey: key,
              queryFn: () => {
                const route = path.join('.');
                if (route === 'meetings.links.list') {
                  const mid = opts?.input?.meetingId ?? '';
                  if (Object.hasOwn(state.linksByMeeting, mid)) return Promise.resolve(state.linksByMeeting[mid]);
                }
                if (route === 'crm.contacts.conversations') {
                  const pid = opts?.input?.partyId ?? '';
                  state.partyConversationCalls.push(pid);
                  if (Object.hasOwn(state.conversationsByParty, pid)) return Promise.resolve(state.conversationsByParty[pid]);
                }
                if (route === 'conversations.get') {
                  const cid = opts?.input?.conversationId ?? '';
                  state.conversationGetCalls.push(cid);
                  if (state.pendingConversations.has(cid)) return new Promise(() => undefined);
                  if (Object.hasOwn(state.detailsByConversation, cid)) return Promise.resolve(state.detailsByConversation[cid]);
                }
                return Promise.reject(new Error(`not fetched: ${route}`));
              },
            };
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: state.client, errorMessage: String };
});
vi.mock('../src/lib/auth.ts', () => ({ getConfig: () => ({ modules: state.modules }) }));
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
vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useParams: () => {
    if (state.paramsThrow) throw new TypeError("Cannot read properties of null (reading 'stores')");
    return state.params;
  },
  useNavigate: () => (target: unknown) => {
    state.navigated.push(target);
    if (state.navigateImpl) return state.navigateImpl(target);
    return Promise.resolve();
  },
}));

// Install the scoped DOM before loading react-dom/client so React 19 enables input and change tracking on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  MeetingZalo,
  WINDOW_POLL_MS,
  isZaloWindowExpired,
  normalizeZaloReplyReason,
  useZaloSectionActive,
  zaloThreadsOf,
  zaloWindowPollInterval,
} = await import('../src/components/meeting-zalo.tsx');

const item = (id: string, over: Partial<ActionItemView> = {}): ActionItemView => ({
  id,
  stage: 'published',
  status: 'accepted',
  title: 'Gửi báo giá',
  who: 'Chị Lan (nhân viên nội bộ)',
  whoUserId: null,
  when: 'thứ sáu',
  whenDate: '2026-12-31',
  transcriptSeconds: 125,
  flags: [],
  tainted: false,
  taskId: null,
  positions: [],
  clean: false,
  suggestion: null,
  ...over,
});

const thread = (id: string, provider = 'zalo_oa', kind = 'direct', lastMessageAt: string | null = '2026-11-14T08:00:00.000Z') => ({
  id,
  kind,
  status: 'new',
  channel: { connectionId: 'cc1', provider, displayName: 'OA Cửa hàng' },
  lastMessageAt,
});

const detail = (allowed: boolean, reason: string | null = null, replyWindowUntil: string | null = null, contactName = 'Anh Nam') => ({
  conversation: { contact: { partyName: contactName, displayName: `${contactName} Zalo` }, channel: { displayName: 'OA Cửa hàng' }, replyWindowUntil },
  reply: { allowed, reason },
});

const partyLink = (id: string, targetId: string, meetingId = 'm1', kind = 'party') => ({
  id,
  meetingId,
  kind,
  targetId,
  label: `Party ${targetId}`,
  createdBy: 'u1',
  createdAt: '2026-11-11T08:00:00.000Z',
});

function render(threads: unknown[], reply: { allowed: boolean; reason: string | null; until?: string | null } | null, locale: 'en' | 'vi' = 'en', summary: string | null = 'Tóm tắt nội bộ'): string {
  state.client.setQueryData(['meetings', 'links', 'list', { meetingId: 'm1' }], [partyLink('l1', 'p1')]);
  state.client.setQueryData(['crm', 'contacts', 'conversations', { partyId: 'p1' }], threads);
  if (reply) state.client.setQueryData(['conversations', 'get', { conversationId: 't1' }], detail(reply.allowed, reply.reason, reply.until ?? null));
  const node: ReactNode = (
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <MeetingZalo meetingId="m1" title="Họp với anh Nam" summary={summary} decisions={['Chốt giá 10 triệu']} items={[item('a')]} />
      </IntlProvider>
    </QueryClientProvider>
  );
  return renderToStaticMarkup(node);
}

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function pickSelect(node: FakeDomNode | null | undefined, value: string): void {
  if (!node) throw new Error('Expected select node');
  for (const option of node.options) option.selected = option.value === value;
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 100): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function resetState(): void {
  state.client.clear();
  state.modules = ['kernel', 'crm', 'social', 'meetings'];
  state.params = { slug: 'acme' };
  state.paramsThrow = false;
  state.linksByMeeting = {};
  state.conversationsByParty = {};
  state.detailsByConversation = {};
  state.pendingConversations.clear();
  state.partyConversationCalls = [];
  state.conversationGetCalls = [];
  state.handoffOk = true;
  state.handoffs = [];
  state.clearedHandoffs = [];
  state.navigated = [];
  state.navigateImpl = null;
}

describe('zaloThreadsOf', () => {
  it('keeps only Zalo direct threads, once each, newest first', () => {
    // Thread `a` is listed under two contacts (a company and its person): it counts once, with the later of its two dates in the second list.
    const found = zaloThreadsOf([
      [thread('a', 'zalo_oa', 'direct', '2026-11-01T00:00:00.000Z'), thread('b', 'facebook_page'), thread('c', 'zalo_oa', 'comment_thread')],
      [thread('d', 'zalo_oa', 'direct', '2026-11-10T00:00:00.000Z'), thread('a', 'zalo_oa', 'direct', '2026-11-12T00:00:00.000Z')],
      undefined,
    ]);
    expect(found.map((x) => x.id)).toEqual(['a', 'd']);
    expect(zaloThreadsOf([[thread('x', 'zalo_oa', 'direct', '2026-11-01T00:00:00.000Z'), thread('y', 'zalo_oa', 'direct', '2026-11-09T00:00:00.000Z')]]).map((x) => x.id)).toEqual(['y', 'x']);
  });

  it('retains the newest valid non-null lastMessageAt when a duplicate carries an older, null, or invalid timestamp (#10388)', () => {
    const olderLater = zaloThreadsOf([
      [thread('a', 'zalo_oa', 'direct', '2026-11-12T00:00:00.000Z'), thread('d', 'zalo_oa', 'direct', '2026-11-10T00:00:00.000Z')],
      [thread('a', 'zalo_oa', 'direct', '2026-11-01T00:00:00.000Z')],
      [thread('a', 'zalo_oa', 'direct', null)],
      [thread('a', 'zalo_oa', 'direct', 'not-a-timestamp')],
    ]);
    expect(olderLater).toEqual([
      { id: 'a', lastMessageAt: '2026-11-12T00:00:00.000Z' },
      { id: 'd', lastMessageAt: '2026-11-10T00:00:00.000Z' },
    ]);

    const nullFirst = zaloThreadsOf([
      [thread('a', 'zalo_oa', 'direct', null), thread('b', 'zalo_oa', 'direct', 'invalid-date')],
      [thread('a', 'zalo_oa', 'direct', '2026-11-05T00:00:00.000Z'), thread('b', 'zalo_oa', 'direct', '2026-11-06T00:00:00.000Z')],
    ]);
    expect(nullFirst).toEqual([
      { id: 'b', lastMessageAt: '2026-11-06T00:00:00.000Z' },
      { id: 'a', lastMessageAt: '2026-11-05T00:00:00.000Z' },
    ]);
  });

  it('orders valid timestamps by instant across timezone offsets, places null last with deterministic id tie-breaks, and caps at 5 (#10388)', () => {
    const found = zaloThreadsOf([
      [
        thread('t-offset-earlier', 'zalo_oa', 'direct', '2026-11-12T08:00:00+07:00'), // 01:00Z
        thread('t-utc-later', 'zalo_oa', 'direct', '2026-11-12T02:00:00.000Z'), // 02:00Z
        thread('t-null-a', 'zalo_oa', 'direct', null),
        thread('t-null-z', 'zalo_oa', 'direct', 'bad-date'),
        thread('t-mid-1', 'zalo_oa', 'direct', '2026-11-11T00:00:00.000Z'),
        thread('t-mid-2', 'zalo_oa', 'direct', '2026-11-10T00:00:00.000Z'),
      ],
    ]);
    expect(found).toEqual([
      { id: 't-utc-later', lastMessageAt: '2026-11-12T02:00:00.000Z' },
      { id: 't-offset-earlier', lastMessageAt: '2026-11-12T08:00:00+07:00' },
      { id: 't-mid-1', lastMessageAt: '2026-11-11T00:00:00.000Z' },
      { id: 't-mid-2', lastMessageAt: '2026-11-10T00:00:00.000Z' },
      { id: 't-null-z', lastMessageAt: null },
    ]);
  });
});

describe('isZaloWindowExpired and normalizeZaloReplyReason (#10388)', () => {
  it('fails closed on unparseable, blank, or elapsed timestamps while allowing null/future deadlines', () => {
    const now = Date.parse('2026-12-19T12:00:00.000Z');
    expect(isZaloWindowExpired(null, now)).toBe(false);
    expect(isZaloWindowExpired(undefined, now)).toBe(false);
    expect(isZaloWindowExpired('2026-12-19T12:00:01.000Z', now)).toBe(false);
    expect(isZaloWindowExpired('2026-12-19T12:00:00.000Z', now)).toBe(true);
    expect(isZaloWindowExpired('2026-12-19T11:59:59.000Z', now)).toBe(true);
    expect(isZaloWindowExpired('', now)).toBe(true);
    expect(isZaloWindowExpired('   ', now)).toBe(true);
    expect(isZaloWindowExpired('not-a-date', now)).toBe(true);
    expect(isZaloWindowExpired('2026-99-99', now)).toBe(true);
    expect(isZaloWindowExpired('2026-12-19T12:00:01.000Z', Number.NaN)).toBe(true);
  });

  it('allowlists known replyBlocked reasons and maps unknown/prototype values fail-closed to not_supported', () => {
    const allowlisted = [
      'channel_inactive',
      'not_supported',
      'window_closed',
      'business_stopped',
      'business_read_only',
      'window_closed_whatsapp',
    ] as const;
    for (const reason of allowlisted) {
      expect(normalizeZaloReplyReason(reason)).toBe(reason);
    }
    expect(normalizeZaloReplyReason('unknown_server_reason')).toBe('not_supported');
    expect(normalizeZaloReplyReason('toString')).toBe('not_supported');
    expect(normalizeZaloReplyReason('__proto__')).toBe('not_supported');
    expect(normalizeZaloReplyReason('')).toBe('not_supported');
    expect(normalizeZaloReplyReason(null)).toBe('not_supported');
    expect(normalizeZaloReplyReason(undefined)).toBe('not_supported');
  });
});

describe('MeetingZalo', () => {
  beforeEach(() => {
    resetState();
  });

  it('offers the published lines to tick and an enabled button only while the reply window is open and a line is ticked (nothing ticked: disabled)', () => {
    const html = render([thread('t1')], { allowed: true, reason: null });
    expect(html).toContain('data-testid="meeting-zalo"');
    expect(html).toContain('Chốt giá 10 triệu');
    expect(html).toContain('Gửi báo giá');
    expect(html).toContain('31/12/2026');
    // Nothing is ticked yet, so the text is empty and the button is off.
    expect(html).toContain(en.meetings.zalo.nothing);
    expect(html).toMatch(/data-testid="meeting-zalo-open"[^>]*disabled|disabled[^>]*data-testid="meeting-zalo-open"/);
    expect(html).not.toContain('meeting-zalo-closed');
  });

  it('never shows an action item owner, and the summary is offered but not ticked', () => {
    const html = render([thread('t1')], { allowed: true, reason: null });
    expect(html).not.toContain('Chị Lan');
    expect(html).toContain(en.meetings.zalo.summary);
    expect(html).not.toMatch(/Tóm tắt nội bộ<\/textarea>/);
  });

  it("says why when the reply window is closed, with Hộp thư's own words for it", () => {
    const html = render([thread('t1')], { allowed: false, reason: 'window_closed' });
    expect(html).toContain('meeting-zalo-closed');
    expect(html).toContain(en.conversations.replyBlocked.window_closed);
  });

  it('maps unknown server reply reasons fail-closed to not_supported without leaking raw i18n keys (#10388)', () => {
    const html = render([thread('t1')], { allowed: false, reason: 'future_unmapped_reason' });
    expect(html).toContain('meeting-zalo-closed');
    expect(html).toContain(en.conversations.replyBlocked.not_supported);
    expect(html).not.toContain('future_unmapped_reason');
    expect(html).not.toContain('replyBlocked.');
  });

  it('treats a window whose own end has passed or is unparseable as closed even when the last read said open', () => {
    const passed = render([thread('t1')], { allowed: true, reason: null, until: '2020-01-01T00:00:00.000Z' });
    expect(passed).toContain('meeting-zalo-closed');
    expect(passed).toContain(en.conversations.replyBlocked.window_closed);
    const invalid = render([thread('t1')], { allowed: true, reason: null, until: 'not-a-timestamp' });
    expect(invalid).toContain('meeting-zalo-closed');
    expect(invalid).toContain(en.conversations.replyBlocked.window_closed);
    const open = render([thread('t1')], { allowed: true, reason: null, until: '2999-01-01T00:00:00.000Z' });
    expect(open).not.toContain('meeting-zalo-closed');
  });

  it('shows nothing without a Zalo thread, without the CRM or Hộp thư module, or while the thread has not been read yet (with live status region)', () => {
    expect(render([thread('t1', 'facebook_page')], null)).toBe('');
    expect(render([], null)).toBe('');
    state.modules = ['kernel', 'meetings'];
    expect(render([thread('t1')], null)).toBe('');
    state.modules = ['kernel', 'crm', 'social', 'meetings'];
    const waiting = render([thread('t1')], null);
    expect(waiting).toContain(en.meetings.zalo.loading);
    const escapedLoading = en.meetings.zalo.loading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    expect(waiting).toMatch(new RegExp(`<p[^>]*role="status"[^>]*aria-live="polite"[^>]*data-testid="meeting-zalo-loading"[^>]*>${escapedLoading}</p>`));
    expect(waiting).toMatch(/data-testid="meeting-zalo-open"[^>]*disabled|disabled[^>]*data-testid="meeting-zalo-open"/);
  });

  it('is written in Vietnamese and English with the same keys', () => {
    const html = render([thread('t1')], { allowed: true, reason: null }, 'vi');
    expect(html).toContain(viMessages.meetings.zalo.title);
    expect(Object.keys(viMessages.meetings.zalo).sort()).toEqual(Object.keys(en.meetings.zalo).sort());
  });

  it('does not call useParams when the panel is hidden (modules missing or no Zalo threads)', () => {
    state.paramsThrow = true;
    expect(render([], null)).toBe('');
    state.modules = ['kernel', 'crm', 'meetings'];
    expect(render([thread('t1')], null)).toBe('');
  });

  it('polls conversation window only while the Zalo section is active (#6546)', () => {
    expect(zaloWindowPollInterval(false)).toBe(false);
    expect(zaloWindowPollInterval(true)).toBe(WINDOW_POLL_MS);
    expect(WINDOW_POLL_MS).toBe(60_000);
  });
});

describe('MeetingZalo mounted hardening (#10388)', () => {
  const dom = createScopedDomHarness();
  let savedIntersectionObserver: { had: boolean; value: unknown } | null = null;
  let observedTargets: FakeDomNode[] = [];
  let disconnectedCount = 0;
  let observerCallbacks: Array<(entries: Array<{ isIntersecting: boolean }>) => void> = [];

  function installMockIntersectionObserver(): void {
    savedIntersectionObserver = {
      had: 'IntersectionObserver' in globalThis,
      value: (globalThis as Record<string, unknown>).IntersectionObserver,
    };
    observedTargets = [];
    disconnectedCount = 0;
    observerCallbacks = [];
    class MockIntersectionObserver {
      constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
        observerCallbacks.push(cb);
      }
      observe(target: FakeDomNode) {
        observedTargets.push(target);
      }
      unobserve() {}
      disconnect() {
        disconnectedCount += 1;
      }
    }
    (globalThis as Record<string, unknown>).IntersectionObserver = MockIntersectionObserver;
  }

  function restoreIntersectionObserver(): void {
    if (!savedIntersectionObserver) return;
    if (savedIntersectionObserver.had) {
      (globalThis as Record<string, unknown>).IntersectionObserver = savedIntersectionObserver.value;
    } else {
      delete (globalThis as Record<string, unknown>).IntersectionObserver;
    }
    savedIntersectionObserver = null;
  }

  function wrap(node: ReactNode, locale: 'en' | 'vi' = 'en') {
    return (
      <QueryClientProvider client={state.client}>
        <IntlProvider locale={locale} messages={catalog(locale)}>
          {node}
        </IntlProvider>
      </QueryClientProvider>
    );
  }

  async function mount(node: ReactNode, locale: 'en' | 'vi' = 'en'): Promise<{ body: FakeDomNode; container: FakeDomNode; rerender: (next: ReactNode) => Promise<void> }> {
    const body = dom.installScopedDom();
    const doc = globalThis.document as unknown as Record<string, unknown>;
    doc.oninput = null;
    doc.onchange = null;
    doc.visibilityState = 'visible';
    installMockIntersectionObserver();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);
    await act(async () => {
      root.render(wrap(node, locale));
      await flushMicrotasks();
    });
    return {
      body,
      container,
      rerender: async (next: ReactNode) => {
        await act(async () => {
          root.render(wrap(next, locale));
          await flushMicrotasks();
        });
      },
    };
  }

  beforeEach(() => {
    resetState();
  });

  afterEach(async () => {
    await dom.teardownScopedDom();
    restoreIntersectionObserver();
    state.client.clear();
    vi.restoreAllMocks();
  });

  it('re-checks window expiry at click time, blocks handoff/navigation, and immediately displays closed banner', async () => {
    const baseNow = Date.parse('2026-12-19T12:00:00.000Z');
    let currentNow = baseNow;
    vi.spyOn(Date, 'now').mockImplementation(() => currentNow);

    state.linksByMeeting.m1 = [partyLink('l1', 'p1')];
    state.conversationsByParty.p1 = [thread('t1')];
    state.detailsByConversation.t1 = detail(true, null, '2026-12-19T12:00:05.000Z');

    const { container } = await mount(
      <MeetingZalo meetingId="m1" title="Họp với anh Nam" summary="Tóm tắt" decisions={['Chốt giá 10 triệu']} items={[item('a')]} />,
    );
    await waitUntil(
      () => container.querySelector('[data-testid="meeting-zalo-open"]') !== null && container.querySelector('[data-testid="meeting-zalo-loading"]') === null,
      'meeting-zalo detail loaded',
    );

    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-zalo-decisions-select-all"]'));
    });
    expect(container.querySelector('[data-testid="meeting-zalo-open"]')?.getAttribute('disabled')).toBeNull();
    expect(container.querySelector('[data-testid="meeting-zalo-closed"]')).toBeNull();

    // Advance the clock past replyWindowUntil without triggering a render first.
    currentNow = Date.parse('2026-12-19T12:00:06.000Z');
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-zalo-open"]'));
      await flushMicrotasks();
    });

    expect(state.handoffs).toHaveLength(0);
    expect(state.navigated).toHaveLength(0);
    expect(container.querySelector('[data-testid="meeting-zalo-closed"]')?.textContent).toContain(en.conversations.replyBlocked.window_closed);
    expect(container.querySelector('[data-testid="meeting-zalo-open"]')?.getAttribute('disabled')).not.toBeNull();
  });

  it('blocks navigation cleanly when slug is missing or blank', async () => {
    state.params = { slug: '   ' };
    state.linksByMeeting.m1 = [partyLink('l1', 'p1')];
    state.conversationsByParty.p1 = [thread('t1')];
    state.detailsByConversation.t1 = detail(true, null, '2999-01-01T00:00:00.000Z');

    const { container } = await mount(
      <MeetingZalo meetingId="m1" title="Họp với anh Nam" summary="Tóm tắt" decisions={['Chốt giá 10 triệu']} items={[item('a')]} />,
    );
    await waitUntil(
      () => container.querySelector('[data-testid="meeting-zalo-open"]') !== null && container.querySelector('[data-testid="meeting-zalo-loading"]') === null,
      'meeting-zalo detail loaded',
    );

    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-zalo-decisions-select-all"]'));
    });
    const openBtn = container.querySelector('[data-testid="meeting-zalo-open"]');
    expect(openBtn?.getAttribute('disabled')).not.toBeNull();
    await act(async () => {
      clickNode(openBtn);
      await flushMicrotasks();
    });
    expect(state.handoffs).toHaveLength(0);
    expect(state.navigated).toHaveLength(0);
  });

  it('prevents duplicate handoffs on rapid double-click and unlocks opening after rejected or cancelled navigation', async () => {
    state.linksByMeeting.m1 = [partyLink('l1', 'p1')];
    state.conversationsByParty.p1 = [thread('t1')];
    state.detailsByConversation.t1 = detail(true, null, '2999-01-01T00:00:00.000Z');

    const nav1 = createDeferred<void>();
    const nav2 = createDeferred<void>();
    let callCount = 0;
    state.navigateImpl = () => {
      callCount += 1;
      return callCount === 1 ? nav1.promise : nav2.promise;
    };

    const { container } = await mount(
      <MeetingZalo meetingId="m1" title="Họp với anh Nam" summary="Tóm tắt" decisions={['Chốt giá 10 triệu']} items={[item('a')]} />,
    );
    await waitUntil(
      () => container.querySelector('[data-testid="meeting-zalo-open"]') !== null && container.querySelector('[data-testid="meeting-zalo-loading"]') === null,
      'meeting-zalo detail loaded',
    );

    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-zalo-decisions-select-all"]'));
    });

    // Rapid double-click before React re-renders: synchronous openingRef must block the second call.
    await act(async () => {
      const btn = container.querySelector('[data-testid="meeting-zalo-open"]');
      clickNode(btn);
      clickNode(btn);
    });
    expect(state.handoffs).toHaveLength(1);
    expect(state.navigated).toHaveLength(1);
    expect(container.querySelector('[data-testid="meeting-zalo-open"]')?.getAttribute('disabled')).not.toBeNull();

    // Rejected navigation clears the failed handoff and unlocks opening.
    await act(async () => {
      nav1.reject(new Error('navigation blocked'));
      await flushMicrotasks();
    });
    expect(state.clearedHandoffs).toEqual(['t1']);
    expect(container.querySelector('[data-testid="meeting-zalo-open"]')?.getAttribute('disabled')).toBeNull();

    // Cancelled/resolved navigation while panel stays mounted also unlocks opening cleanly.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-zalo-open"]'));
    });
    expect(state.handoffs).toHaveLength(2);
    expect(state.navigated).toHaveLength(2);
    await act(async () => {
      nav2.resolve();
      await flushMicrotasks();
    });
    expect(state.clearedHandoffs).toEqual(['t1']);
    expect(container.querySelector('[data-testid="meeting-zalo-open"]')?.getAttribute('disabled')).toBeNull();
  });

  it('clears storageFailed banner when switching threads or editing selections', async () => {
    state.handoffOk = false;
    state.linksByMeeting.m1 = [partyLink('l1', 'p1')];
    state.conversationsByParty.p1 = [
      thread('t1', 'zalo_oa', 'direct', '2026-11-15T08:00:00.000Z'),
      thread('t2', 'zalo_oa', 'direct', '2026-11-14T08:00:00.000Z'),
    ];
    state.detailsByConversation.t1 = detail(true, null, '2999-01-01T00:00:00.000Z', 'Anh Nam');
    state.detailsByConversation.t2 = detail(true, null, '2999-01-01T00:00:00.000Z', 'Chị Hoa');

    const { container } = await mount(
      <MeetingZalo meetingId="m1" title="Họp với anh Nam" summary="Tóm tắt" decisions={['Chốt giá 10 triệu']} items={[item('a')]} />,
    );
    await waitUntil(
      () => container.querySelector('[data-testid="meeting-zalo-open"]') !== null && container.querySelector('[data-testid="meeting-zalo-loading"]') === null,
      'meeting-zalo detail loaded',
    );

    // Trigger storageFailed banner.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-zalo-decisions-select-all"]'));
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-zalo-open"]'));
      await flushMicrotasks();
    });
    expect(container.textContent).toContain(en.meetings.zalo.storageFailed);
    expect(container.querySelector('[data-testid="meeting-zalo-open"]')?.getAttribute('disabled')).toBeNull();

    // Switching threads clears storageFailed.
    await act(async () => {
      pickSelect(container.querySelector('select[data-slot="native-select"]'), 't2');
    });
    expect(container.textContent).not.toContain(en.meetings.zalo.storageFailed);

    // Re-trigger storageFailed on the switched thread, then editing a selection clears it.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-zalo-open"]'));
      await flushMicrotasks();
    });
    expect(state.handoffs.at(-1)?.id).toBe('t2');
    expect(container.textContent).toContain(en.meetings.zalo.storageFailed);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-zalo-items-select-all"]'));
    });
    expect(container.textContent).not.toContain(en.meetings.zalo.storageFailed);
  });

  it('deduplicates partyIds so each unique linked party issues only one conversations RPC', async () => {
    state.linksByMeeting.m1 = [
      partyLink('l1', 'p1'),
      partyLink('l2', 'p1'),
      partyLink('l3', 'p2'),
      partyLink('l4', 'deal-1', 'm1', 'deal'),
    ];
    state.conversationsByParty.p1 = [thread('t1', 'zalo_oa', 'direct', '2026-11-15T08:00:00.000Z')];
    state.conversationsByParty.p2 = [thread('t1', 'zalo_oa', 'direct', '2026-11-10T08:00:00.000Z')];
    state.detailsByConversation.t1 = detail(true, null, '2999-01-01T00:00:00.000Z');

    const { container } = await mount(
      <MeetingZalo meetingId="m1" title="Họp với anh Nam" summary="Tóm tắt" decisions={['Chốt giá 10 triệu']} items={[item('a')]} />,
    );
    await waitUntil(
      () => container.querySelector('[data-testid="meeting-zalo"]') !== null && container.querySelector('[data-testid="meeting-zalo-loading"]') === null,
      'meeting-zalo detail loaded',
    );

    expect(state.partyConversationCalls).toEqual(['p1', 'p2']);
  });

  it('resets panel state on cross-org slug switch for the same meetingId via key isolation', async () => {
    state.params = { slug: 'org-a' };
    state.linksByMeeting.m1 = [partyLink('l1', 'p1')];
    state.conversationsByParty.p1 = [thread('t1')];
    state.detailsByConversation.t1 = detail(true, null, '2999-01-01T00:00:00.000Z');

    const { container, rerender } = await mount(
      <MeetingZalo meetingId="m1" title="Họp với anh Nam" summary="Tóm tắt" decisions={['Chốt giá 10 triệu']} items={[item('a')]} />,
    );
    await waitUntil(
      () => container.querySelector('[data-testid="meeting-zalo-budget"]') !== null && container.querySelector('[data-testid="meeting-zalo-loading"]') === null,
      'budget and detail rendered',
    );

    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-zalo-decisions-select-all"]'));
    });
    expect(Number(container.querySelector('[data-testid="meeting-zalo-budget"]')?.getAttribute('aria-valuenow'))).toBeGreaterThan(0);

    // Switch org slug while keeping the same meetingId: ZaloPanel must remount with empty selection.
    state.params = { slug: 'org-b' };
    await rerender(
      <MeetingZalo meetingId="m1" title="Họp với anh Nam" summary="Tóm tắt" decisions={['Chốt giá 10 triệu']} items={[item('a')]} />,
    );
    expect(Number(container.querySelector('[data-testid="meeting-zalo-budget"]')?.getAttribute('aria-valuenow'))).toBe(0);
  });

  it('attaches IntersectionObserver and focus listeners after delayed mount from null and cleans up on unmount', async () => {
    function DelayedHarness() {
      const [show, setShow] = useState(false);
      const [sectionEl, setSectionEl] = useState<HTMLElement | null>(null);
      const active = useZaloSectionActive(sectionEl);
      return (
        <div>
          <button type="button" data-testid="toggle-section" onClick={() => setShow((prev) => !prev)}>
            Toggle
          </button>
          <span data-testid="active-flag">{String(active)}</span>
          <span data-testid="outside-target">Outside</span>
          {show ? (
            <section ref={setSectionEl} data-testid="delayed-section">
              <button type="button" data-testid="inside-target">
                Inside
              </button>
            </section>
          ) : null}
        </div>
      );
    }

    const { body, container } = await mount(<DelayedHarness />);
    expect(observedTargets).toHaveLength(0);
    expect(container.querySelector('[data-testid="active-flag"]')?.textContent).toBe('false');

    // Mount section after initial null render: IntersectionObserver and focus listeners must attach.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="toggle-section"]'));
      await flushMicrotasks();
    });
    const section = container.querySelector('[data-testid="delayed-section"]');
    expect(section).not.toBeNull();
    expect(observedTargets).toEqual([section]);
    expect(observerCallbacks).toHaveLength(1);

    // Intersection toggles active state.
    await act(async () => {
      observerCallbacks[0]?.([{ isIntersecting: true }]);
    });
    expect(container.querySelector('[data-testid="active-flag"]')?.textContent).toBe('true');

    // Page hidden disables polling even while intersecting.
    const doc = globalThis.document as unknown as Record<string, unknown>;
    doc.visibilityState = 'hidden';
    await act(async () => {
      body.dispatchEvent({ type: 'visibilitychange', bubbles: true });
    });
    expect(container.querySelector('[data-testid="active-flag"]')?.textContent).toBe('false');

    doc.visibilityState = 'visible';
    await act(async () => {
      body.dispatchEvent({ type: 'visibilitychange', bubbles: true });
      observerCallbacks[0]?.([{ isIntersecting: false }]);
    });
    expect(container.querySelector('[data-testid="active-flag"]')?.textContent).toBe('false');

    // Focus inside activates; focusout to another inside child keeps active; focusout to outside deactivates.
    await act(async () => {
      section?.dispatchEvent({ type: 'focusin', bubbles: true });
    });
    expect(container.querySelector('[data-testid="active-flag"]')?.textContent).toBe('true');

    const inside = container.querySelector('[data-testid="inside-target"]');
    await act(async () => {
      section?.dispatchEvent({ type: 'focusout', bubbles: true, relatedTarget: inside });
    });
    expect(container.querySelector('[data-testid="active-flag"]')?.textContent).toBe('true');

    const outside = container.querySelector('[data-testid="outside-target"]');
    await act(async () => {
      section?.dispatchEvent({ type: 'focusout', bubbles: true, relatedTarget: outside });
    });
    expect(container.querySelector('[data-testid="active-flag"]')?.textContent).toBe('false');

    // Unmounting section disconnects observer and removes focus listeners cleanly.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="toggle-section"]'));
      await flushMicrotasks();
    });
    expect(disconnectedCount).toBe(1);
    await act(async () => {
      section?.dispatchEvent({ type: 'focusin', bubbles: true });
    });
    expect(container.querySelector('[data-testid="active-flag"]')?.textContent).toBe('false');
  });

  it('exposes role="status" and aria-live="polite" on the loading indicator while conversation details are pending', async () => {
    state.linksByMeeting.m1 = [partyLink('l1', 'p1')];
    state.conversationsByParty.p1 = [thread('t1')];
    state.pendingConversations.add('t1');

    const { container } = await mount(
      <MeetingZalo meetingId="m1" title="Họp với anh Nam" summary="Tóm tắt" decisions={['Chốt giá 10 triệu']} items={[item('a')]} />,
    );
    await waitUntil(() => container.querySelector('[data-testid="meeting-zalo-loading"]') !== null, 'loading status rendered');

    const loading = container.querySelector('[data-testid="meeting-zalo-loading"]');
    expect(loading?.getAttribute('role')).toBe('status');
    expect(loading?.getAttribute('aria-live')).toBe('polite');
    expect(loading?.textContent).toBe(en.meetings.zalo.loading);
  });
});
