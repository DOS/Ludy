// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for MeetingZalo residual hardening (#11052): strict ISO due-date formatting,
// bounded/trimmed partyIds fan-out, deterministic equal-epoch thread tie-breaking, sanitized empty
// Copy Fallback gating, stale/in-flight copy feedback reset on thread or draft changes, section-scoped
// Select All / Clear All aria-labels, preview textarea aria-invalid, and IntersectionObserver-absent fallback.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, useState, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MEETING_ZALO_DRAFT_MAX, type ActionItemView } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog, type Messages } from '../src/i18n/runtime.ts';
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
  linksByMeeting: {} as Record<string, unknown[]>,
  conversationsByParty: {} as Record<string, unknown[]>,
  detailsByConversation: {} as Record<string, unknown>,
  partyConversationCalls: [] as string[],
  copiedTexts: [] as string[],
  copyImpl: null as ((text: string) => Promise<boolean>) | null,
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

vi.mock('../src/lib/meeting-insights-workbench.ts', () => ({
  copyInsightsText: (text: string) => {
    state.copiedTexts.push(text);
    if (state.copyImpl) return state.copyImpl(text);
    return Promise.resolve(true);
  },
}));

vi.mock('../src/lib/reply-handoff.ts', () => ({
  putReplyHandoff: () => true,
  takeReplyHandoff: () => null,
}));

vi.mock('@ludy/ui/components/checkbox', async () => {
  const { createElement: h } = await import('react');
  return {
    Checkbox: ({
      checked,
      disabled,
      onCheckedChange,
      ...rest
    }: {
      checked?: boolean;
      disabled?: boolean;
      onCheckedChange?: (next: boolean) => void;
      [k: string]: unknown;
    }) =>
      h('button', {
        type: 'button',
        role: 'checkbox',
        'aria-checked': Boolean(checked),
        disabled: Boolean(disabled),
        onClick: () => {
          if (!disabled) onCheckedChange?.(!checked);
        },
        ...rest,
      }),
  };
});

vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useParams: () => state.params,
  useNavigate: () => () => Promise.resolve(),
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  MeetingZalo,
  PARTY_IDS_MAX,
  dedupeZaloPartyIds,
  formatZaloDueDate,
  isZaloWindowExpired,
  normalizeZaloReplyReason,
  useZaloSectionActive,
  zaloThreadsOf,
} = await import('../src/components/meeting-zalo.tsx');

const item = (id: string, over: Partial<ActionItemView> = {}): ActionItemView => ({
  id,
  stage: 'published',
  status: 'accepted',
  title: 'Gửi báo giá',
  who: 'Chị Lan',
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

const thread = (id: string, lastMessageAt: string | null = '2026-11-14T08:00:00.000Z') => ({
  id,
  kind: 'direct',
  status: 'new',
  channel: { connectionId: 'cc1', provider: 'zalo_oa', displayName: 'OA Cửa hàng' },
  lastMessageAt,
});

const detail = (allowed: boolean, reason: string | null = null, replyWindowUntil: string | null = '2999-01-01T00:00:00.000Z', contactName = 'Anh Nam') => ({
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
  state.linksByMeeting = {};
  state.conversationsByParty = {};
  state.detailsByConversation = {};
  state.partyConversationCalls = [];
  state.copiedTexts = [];
  state.copyImpl = null;
}

describe('MeetingZalo hardening helpers (#11052)', () => {
  it('formatZaloDueDate formats only valid strict YYYY-MM-DD calendar days and rejects malformed strings', () => {
    expect(formatZaloDueDate('2026-12-31')).toBe('31/12/2026');
    expect(formatZaloDueDate('2024-02-29')).toBe('29/02/2024');
    expect(formatZaloDueDate('2026-01-05')).toBe('05/01/2026');

    expect(formatZaloDueDate('2026-02-29')).toBeNull();
    expect(formatZaloDueDate('2026-02-30')).toBeNull();
    expect(formatZaloDueDate('2026-13-01')).toBeNull();
    expect(formatZaloDueDate('2026-00-10')).toBeNull();
    expect(formatZaloDueDate('0000-01-01')).toBeNull();
    // A year before 100 is refused like the open-actions filters do (#11123); year 100 and later read as written.
    expect(formatZaloDueDate('0001-01-01')).toBeNull();
    expect(formatZaloDueDate('0099-12-31')).toBeNull();
    expect(formatZaloDueDate('0100-01-01')).toBe('01/01/0100');
    expect(formatZaloDueDate('1999-12-31')).toBe('31/12/1999');
    // The leap day: 2000 is a leap year, 1900 and 0100 are not, and 2023 is not.
    expect(formatZaloDueDate('2000-02-29')).toBe('29/02/2000');
    expect(formatZaloDueDate('1900-02-29')).toBeNull();
    expect(formatZaloDueDate('0100-02-29')).toBeNull();
    expect(formatZaloDueDate('2023-02-29')).toBeNull();
    expect(formatZaloDueDate('2026-12-31T08:00:00Z')).toBeNull();
    expect(formatZaloDueDate(' 2026-12-31 ')).toBeNull();
    expect(formatZaloDueDate('tuần sau')).toBeNull();
    expect(formatZaloDueDate('foo-bar')).toBeNull();
    expect(formatZaloDueDate('')).toBeNull();
    expect(formatZaloDueDate(null)).toBeNull();
    expect(formatZaloDueDate(undefined)).toBeNull();
  });

  it('dedupeZaloPartyIds trims, deduplicates, filters non-party links, and enforces PARTY_IDS_MAX cap', () => {
    expect(dedupeZaloPartyIds(undefined)).toEqual([]);
    expect(
      dedupeZaloPartyIds([
        { kind: 'party', targetId: '  p1  ' },
        { kind: 'party', targetId: 'p1' },
        { kind: 'party', targetId: '   ' },
        { kind: 'deal', targetId: 'd1' },
        { kind: 'party', targetId: 'p2' },
      ]),
    ).toEqual(['p1', 'p2']);

    const many = Array.from({ length: PARTY_IDS_MAX + 6 }, (_, i) => ({ kind: 'party', targetId: `p-${i + 1}` }));
    expect(dedupeZaloPartyIds(many)).toHaveLength(PARTY_IDS_MAX);
    expect(dedupeZaloPartyIds(many, 3)).toEqual(['p-1', 'p-2', 'p-3']);
    expect(dedupeZaloPartyIds(many, 0)).toEqual([]);
    expect(dedupeZaloPartyIds(many, -5)).toEqual([]);
    expect(dedupeZaloPartyIds(many, Number.NaN)).toHaveLength(PARTY_IDS_MAX);
  });

  it('zaloThreadsOf breaks equal-epoch ties deterministically by id regardless of timezone offset string format', () => {
    // Both timestamps represent 2026-11-12T01:00:00.000Z.
    const orderA = zaloThreadsOf([
      [
        thread('thread-a', '2026-11-12T08:00:00+07:00'),
        thread('thread-b', '2026-11-12T01:00:00.000Z'),
      ],
    ]);
    const orderB = zaloThreadsOf([
      [
        thread('thread-b', '2026-11-12T01:00:00.000Z'),
        thread('thread-a', '2026-11-12T08:00:00+07:00'),
      ],
    ]);
    expect(orderA.map((t) => t.id)).toEqual(['thread-b', 'thread-a']);
    expect(orderB.map((t) => t.id)).toEqual(['thread-b', 'thread-a']);
  });

  it('fails closed on invalid window expiry timestamps and unknown or prototype replyBlocked reasons', () => {
    const now = Date.parse('2026-12-21T00:00:00.000Z');
    expect(isZaloWindowExpired('not-a-date', now)).toBe(true);
    expect(normalizeZaloReplyReason('unknown_code')).toBe('not_supported');
    expect(normalizeZaloReplyReason('constructor')).toBe('not_supported');
  });
});

describe('MeetingZalo SSR & mounted residual hardening (#11052)', () => {
  const dom = createScopedDomHarness();
  let savedIntersectionObserver: { had: boolean; value: unknown } | null = null;

  function setIntersectionObserver(next: unknown, remove = false): void {
    if (!savedIntersectionObserver) {
      savedIntersectionObserver = {
        had: 'IntersectionObserver' in globalThis,
        value: (globalThis as Record<string, unknown>).IntersectionObserver,
      };
    }
    if (remove) {
      delete (globalThis as Record<string, unknown>).IntersectionObserver;
    } else {
      (globalThis as Record<string, unknown>).IntersectionObserver = next;
    }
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

  function wrap(node: ReactNode, locale: 'en' | 'vi' = 'en', messages: Messages = catalog(locale)) {
    return (
      <QueryClientProvider client={state.client}>
        <IntlProvider locale={locale} messages={messages}>
          {node}
        </IntlProvider>
      </QueryClientProvider>
    );
  }

  async function mount(
    node: ReactNode,
    opts: { locale?: 'en' | 'vi'; messages?: Messages; withoutObserver?: boolean } = {},
  ): Promise<{ body: FakeDomNode; container: FakeDomNode }> {
    const locale = opts.locale ?? 'en';
    const messages = opts.messages ?? catalog(locale);
    const body = dom.installScopedDom();
    const doc = globalThis.document as unknown as Record<string, unknown>;
    doc.oninput = null;
    doc.onchange = null;
    doc.visibilityState = 'visible';
    if (opts.withoutObserver) {
      setIntersectionObserver(undefined, true);
    } else {
      class StubObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
      setIntersectionObserver(StubObserver);
    }
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);
    await act(async () => {
      root.render(wrap(node, locale, messages));
      await flushMicrotasks();
    });
    return { body, container };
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

  it('omits malformed whenDate strings instead of blindly reversing them on hyphens', () => {
    state.client.setQueryData(['meetings', 'links', 'list', { meetingId: 'm1' }], [partyLink('l1', 'p1')]);
    state.client.setQueryData(['crm', 'contacts', 'conversations', { partyId: 'p1' }], [thread('t1')]);
    state.client.setQueryData(['conversations', 'get', { conversationId: 't1' }], detail(true));

    const html = renderToStaticMarkup(
      wrap(
        <MeetingZalo
          meetingId="m1"
          title="Họp"
          summary={null}
          decisions={[]}
          items={[
            item('ok', { title: 'Valid date', whenDate: '2026-12-31' }),
            item('bad-text', { title: 'Bad text', whenDate: 'foo-bar' }),
            item('bad-iso', { title: 'Bad iso', whenDate: '2026-12-31T10:00:00Z' }),
            item('bad-cal', { title: 'Bad cal', whenDate: '2026-02-30' }),
          ]}
        />,
      ),
    );
    expect(html).toContain('31/12/2026');
    expect(html).not.toContain('bar/foo');
    expect(html).not.toContain('31T10:00:00Z');
    expect(html).not.toContain('30/02/2026');
  });

  it('renders distinct section-scoped aria-labels on Select All / Clear All buttons in EN and VI', () => {
    state.client.setQueryData(['meetings', 'links', 'list', { meetingId: 'm1' }], [partyLink('l1', 'p1')]);
    state.client.setQueryData(['crm', 'contacts', 'conversations', { partyId: 'p1' }], [thread('t1')]);
    state.client.setQueryData(['conversations', 'get', { conversationId: 't1' }], detail(true));

    const enHtml = renderToStaticMarkup(
      wrap(<MeetingZalo meetingId="m1" title="Họp" summary={null} decisions={['Quyết định A']} items={[item('a')]} />, 'en'),
    );
    expect(enHtml).toContain(`aria-label="${en.meetings.zalo.selectAll}: ${en.meetings.zalo.decisions}"`);
    expect(enHtml).toContain(`aria-label="${en.meetings.zalo.clearAll}: ${en.meetings.zalo.decisions}"`);
    expect(enHtml).toContain(`aria-label="${en.meetings.zalo.selectAll}: ${en.meetings.zalo.items}"`);
    expect(enHtml).toContain(`aria-label="${en.meetings.zalo.clearAll}: ${en.meetings.zalo.items}"`);

    const viHtml = renderToStaticMarkup(
      wrap(<MeetingZalo meetingId="m1" title="Họp" summary={null} decisions={['Quyết định A']} items={[item('a')]} />, 'vi'),
    );
    expect(viHtml).toContain(`aria-label="${viMessages.meetings.zalo.selectAll}: ${viMessages.meetings.zalo.decisions}"`);
    expect(viHtml).toContain(`aria-label="${viMessages.meetings.zalo.clearAll}: ${viMessages.meetings.zalo.decisions}"`);
    expect(viHtml).toContain(`aria-label="${viMessages.meetings.zalo.selectAll}: ${viMessages.meetings.zalo.items}"`);
    expect(viHtml).toContain(`aria-label="${viMessages.meetings.zalo.clearAll}: ${viMessages.meetings.zalo.items}"`);
  });

  it('bounds and trims partyIds before issuing crm.contacts.conversations queries', async () => {
    const links = [
      partyLink('dup-space', '  p-1  '),
      partyLink('blank', '   '),
      partyLink('deal', 'deal-1', 'm1', 'deal'),
      ...Array.from({ length: PARTY_IDS_MAX + 5 }, (_, i) => partyLink(`l-${i}`, `p-${i + 1}`)),
    ];
    state.linksByMeeting.m1 = links;
    for (let i = 1; i <= PARTY_IDS_MAX + 5; i += 1) {
      state.conversationsByParty[`p-${i}`] = i === 1 ? [thread('t1')] : [];
    }
    state.detailsByConversation.t1 = detail(true);

    const { container } = await mount(
      <MeetingZalo meetingId="m1" title="Họp" summary={null} decisions={['D1']} items={[item('a')]} />,
    );
    await waitUntil(
      () => container.querySelector('[data-testid="meeting-zalo"]') !== null && container.querySelector('[data-testid="meeting-zalo-loading"]') === null,
      'bounded party query loaded',
    );

    expect(state.partyConversationCalls).toHaveLength(PARTY_IDS_MAX);
    expect(new Set(state.partyConversationCalls).size).toBe(PARTY_IDS_MAX);
    expect(state.partyConversationCalls[0]).toBe('p-1');
    expect(state.partyConversationCalls).not.toContain('deal-1');
    expect(state.partyConversationCalls).not.toContain('   ');
  });

  it('disables Copy Fallback when sanitized text is empty even if draft.hasLines is true', async () => {
    state.linksByMeeting.m1 = [partyLink('l1', 'p1')];
    state.conversationsByParty.p1 = [thread('t1')];
    state.detailsByConversation.t1 = detail(true);

    const baseEn = catalog('en');
    const customMessages = {
      ...baseEn,
      meetings: {
        ...baseEn.meetings,
        zalo: {
          ...baseEn.meetings.zalo,
          heading: '{title}',
          draftSummary: '',
        },
      },
    } as unknown as Messages;

    const { container } = await mount(
      <MeetingZalo
        meetingId="m1"
        title=""
        summary="550e8400-e29b-41d4-a716-446655440000"
        decisions={[]}
        items={[]}
      />,
      { locale: 'en', messages: customMessages },
    );
    await waitUntil(
      () => container.querySelector('[data-testid="meeting-zalo-open"]') !== null && container.querySelector('[data-testid="meeting-zalo-loading"]') === null,
      'panel loaded',
    );

    const summaryCheckbox = container.querySelector('[role="checkbox"]');
    await act(async () => {
      clickNode(summaryCheckbox);
      await flushMicrotasks();
    });

    // Summary is ticked so draft.hasLines is true and Open is enabled, while sanitized copy text is empty so Copy Fallback stays disabled.
    expect(container.querySelector('[data-testid="meeting-zalo-open"]')?.getAttribute('disabled')).toBeNull();
    const copyBtn = container.querySelector('[data-testid="meeting-zalo-copy"]');
    expect(copyBtn?.getAttribute('disabled')).not.toBeNull();

    await act(async () => {
      clickNode(copyBtn);
      await flushMicrotasks();
    });
    expect(state.copiedTexts).toHaveLength(0);
    expect(container.querySelector('[data-testid="meeting-zalo-copy-status"]')?.textContent).toBe('');
  });

  it('resets stale copy feedback and suppresses in-flight copy settlements when switching threads or editing draft', async () => {
    state.linksByMeeting.m1 = [partyLink('l1', 'p1')];
    state.conversationsByParty.p1 = [
      thread('t1', '2026-11-15T08:00:00.000Z'),
      thread('t2', '2026-11-14T08:00:00.000Z'),
    ];
    state.detailsByConversation.t1 = detail(true, null, '2999-01-01T00:00:00.000Z', 'Anh Nam');
    state.detailsByConversation.t2 = detail(true, null, '2999-01-01T00:00:00.000Z', 'Chị Hoa');

    const { container } = await mount(
      <MeetingZalo meetingId="m1" title="Họp" summary={null} decisions={['Quyết định 1']} items={[item('a')]} />,
    );
    await waitUntil(
      () => container.querySelector('[data-testid="meeting-zalo-copy"]') !== null && container.querySelector('[data-testid="meeting-zalo-loading"]') === null,
      'panel loaded',
    );

    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-zalo-decisions-select-all"]'));
    });

    // Copy succeeds -> status shows copied.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-zalo-copy"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-zalo-copy-status"]')?.textContent).toBe(en.meetings.zalo.copied);

    // Switching thread clears stale copy status immediately.
    await act(async () => {
      pickSelect(container.querySelector('select[data-slot="native-select"]'), 't2');
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-zalo-copy-status"]')?.textContent).toBe('');

    // Copy again -> editing selection clears stale copy status immediately.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-zalo-copy"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-zalo-copy-status"]')?.textContent).toBe(en.meetings.zalo.copied);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-zalo-items-select-all"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-zalo-copy-status"]')?.textContent).toBe('');

    // In-flight copy settlement after changing draft must be suppressed.
    const pendingCopy = createDeferred<boolean>();
    state.copyImpl = () => pendingCopy.promise;
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-zalo-copy"]'));
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-zalo-items-clear-all"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      pendingCopy.resolve(true);
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-zalo-copy-status"]')?.textContent).toBe('');
  });

  it('sets aria-invalid on preview textarea when draft exceeds MEETING_ZALO_DRAFT_MAX', async () => {
    state.linksByMeeting.m1 = [partyLink('l1', 'p1')];
    state.conversationsByParty.p1 = [thread('t1')];
    state.detailsByConversation.t1 = detail(true);

    const oversizedDecision = 'A'.repeat(MEETING_ZALO_DRAFT_MAX + 50);
    const { container } = await mount(
      <MeetingZalo meetingId="m1" title="Họp" summary={null} decisions={[oversizedDecision]} items={[]} />,
    );
    await waitUntil(
      () => container.querySelector('#zalo-preview') !== null && container.querySelector('[data-testid="meeting-zalo-loading"]') === null,
      'preview textarea mounted',
    );

    expect(container.querySelector('#zalo-preview')?.getAttribute('aria-invalid')).toBe('false');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-zalo-decisions-select-all"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('#zalo-preview')?.getAttribute('aria-invalid')).toBe('true');
  });

  it('Select all ticks NFD, ZWJ-emoji, and tab/CRLF decisions consistently, disables Select all, and includes them in the draft (#11368)', async () => {
    state.linksByMeeting.m1 = [partyLink('l1', 'p1')];
    state.conversationsByParty.p1 = [thread('t1')];
    state.detailsByConversation.t1 = detail(true);

    const nfdDecision = 'Ho\u0323p tua\u0302\u0300n';
    const zwjDecision = 'Chốt 🎉\u200D xong';
    const crlfDecision = 'Gửi báo giá\tnhanh\r\nThứ sáu';
    const invisibleDecision = '\u200B\u2800';

    const { container } = await mount(
      <MeetingZalo
        meetingId="m1"
        title="Họp"
        summary={null}
        decisions={[nfdDecision, zwjDecision, crlfDecision, invisibleDecision]}
        items={[]}
      />,
    );
    await waitUntil(
      () => container.querySelector('#zalo-preview') !== null && container.querySelector('[data-testid="meeting-zalo-loading"]') === null,
      'preview textarea mounted',
    );

    const selectAllBtn = container.querySelector('[data-testid="meeting-zalo-decisions-select-all"]')!;
    const clearAllBtn = container.querySelector('[data-testid="meeting-zalo-decisions-clear-all"]')!;
    expect(selectAllBtn.getAttribute('disabled')).toBeNull();
    expect(clearAllBtn.getAttribute('disabled')).not.toBeNull();

    await act(async () => {
      clickNode(selectAllBtn);
      await flushMicrotasks();
    });

    const checkboxes = container.querySelectorAll('[role="checkbox"]');
    expect(checkboxes).toHaveLength(4);
    expect(checkboxes[0]?.getAttribute('aria-checked')).toBe('true');
    expect(checkboxes[1]?.getAttribute('aria-checked')).toBe('true');
    expect(checkboxes[2]?.getAttribute('aria-checked')).toBe('true');
    expect(checkboxes[3]?.getAttribute('aria-checked')).toBe('false');
    expect(checkboxes[3]?.getAttribute('disabled')).not.toBeNull();
    expect(selectAllBtn.getAttribute('disabled')).not.toBeNull();
    expect(clearAllBtn.getAttribute('disabled')).toBeNull();

    const preview = container.querySelector('#zalo-preview');
    expect(preview?.value).toContain(nfdDecision.normalize('NFC'));
    expect(preview?.value).toContain('Chốt 🎉 xong');
    expect(preview?.value).toContain('Gửi báo giá nhanh Thứ sáu');

    await act(async () => {
      clickNode(clearAllBtn);
      await flushMicrotasks();
    });
    expect(checkboxes[0]?.getAttribute('aria-checked')).toBe('false');
    expect(selectAllBtn.getAttribute('disabled')).toBeNull();
    expect(clearAllBtn.getAttribute('disabled')).not.toBeNull();
  });

  it('defaults useZaloSectionActive inView safely to true when IntersectionObserver is unavailable while respecting visibility and unmount', async () => {
    function NoObserverHarness() {
      const [show, setShow] = useState(false);
      const [sectionEl, setSectionEl] = useState<HTMLElement | null>(null);
      const active = useZaloSectionActive(sectionEl);
      return (
        <div>
          <button type="button" data-testid="toggle" onClick={() => setShow((prev) => !prev)}>
            Toggle
          </button>
          <span data-testid="active">{String(active)}</span>
          {show ? <section ref={setSectionEl} data-testid="section" /> : null}
        </div>
      );
    }

    const { body, container } = await mount(<NoObserverHarness />, { withoutObserver: true });
    expect(container.querySelector('[data-testid="active"]')?.textContent).toBe('false');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="toggle"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="active"]')?.textContent).toBe('true');

    const doc = globalThis.document as unknown as Record<string, unknown>;
    doc.visibilityState = 'hidden';
    await act(async () => {
      body.dispatchEvent({ type: 'visibilitychange', bubbles: true });
    });
    expect(container.querySelector('[data-testid="active"]')?.textContent).toBe('false');

    doc.visibilityState = 'visible';
    await act(async () => {
      body.dispatchEvent({ type: 'visibilitychange', bubbles: true });
    });
    expect(container.querySelector('[data-testid="active"]')?.textContent).toBe('true');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="toggle"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="active"]')?.textContent).toBe('false');
  });
});
