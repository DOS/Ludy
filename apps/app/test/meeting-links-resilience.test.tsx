// SPDX-License-Identifier: AGPL-3.0-only
// Interactive DOM regression tests for MeetingLinks (#10119): meetingId-scoped query invalidations,
// synchronous double-submit and cross-form mutation locks, reactive org module gating, CRM search
// error surfacing and stale debounce suppression, and stale banner clearing across mutations.
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MeetingLink } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_1 = '00000000-0000-4000-8000-000000010119';
const MEETING_2 = '00000000-0000-4000-8000-000000010120';
const PARTY_1 = '00000000-0000-4000-8000-000000020001';
const PARTY_2 = '00000000-0000-4000-8000-000000020002';
const PARTY_3 = '00000000-0000-4000-8000-000000020003';
const DEAL_1 = '00000000-0000-4000-8000-000000030001';
const DEAL_2 = '00000000-0000-4000-8000-000000030002';
const PROJECT_1 = '00000000-0000-4000-8000-000000040001';
const PROJECT_2 = '00000000-0000-4000-8000-000000040002';
const LINK_1 = '00000000-0000-4000-8000-000000050001';
const LINK_2 = '00000000-0000-4000-8000-000000050002';
const LINK_3 = '00000000-0000-4000-8000-000000050003';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const makeLink = (over: Partial<MeetingLink>): MeetingLink => ({
  id: LINK_1,
  meetingId: MEETING_1,
  kind: 'party',
  targetId: PARTY_1,
  label: 'Acme Corp',
  createdBy: 'u1',
  createdAt: '2026-12-19T00:00:00.000Z',
  ...over,
});

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  linksByMeeting: new Map<string, MeetingLink[]>(),
  suggestByMeeting: new Map<
    string,
    {
      tainted: boolean;
      ai: 'off' | 'on';
      parties: Array<{ partyId: string; name: string; mentions: number; invited: boolean }>;
      deals: Array<{ dealId: string; title: string; partyId: string; partyName: string; invited: boolean }>;
    }
  >(),
  projectsList: [] as Array<{ id: string; name: string }>,
  projectsById: new Map<string, { id: string; name: string }>(),
  dealsById: new Map<string, { id: string; title: string; partyName: string }>(),
  dealsByParty: new Map<string, Array<{ id: string; title: string; partyName: string }>>(),
  fetches: [] as string[],
  addCalls: [] as Array<Record<string, unknown>>,
  addGate: null as Deferred<void> | null,
  addNextError: null as unknown,
  removeCalls: [] as Array<Record<string, unknown>>,
  removeGate: null as Deferred<void> | null,
  removeNextError: null as unknown,
  partySearch: vi.fn<(input: { q: string; limit: number }) => Promise<Array<{ id: string; name: string }>>>(),
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'meetings', 'crm', 'projects'] }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.queryClient = new QC({
    defaultOptions: { queries: { retryOnMount: false, retry: false }, mutations: { retry: false } },
  });

  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            return {
              queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
              queryFn: async () => {
                state.fetches.push(route);
                const meetingId = typeof opts?.input?.meetingId === 'string' ? opts.input.meetingId : '';
                if (route === 'meetings.links.list') {
                  return state.linksByMeeting.get(meetingId) ?? [];
                }
                if (route === 'meetings.links.suggest') {
                  return (
                    state.suggestByMeeting.get(meetingId) ?? {
                      tainted: true,
                      ai: 'off',
                      parties: [],
                      deals: [],
                    }
                  );
                }
                if (route === 'meetings.salesInsight.status') {
                  return { available: false, enabled: false, reason: 'off', deal: null };
                }
                if (route === 'meetings.series.contextHistory') {
                  return { scopes: [], meetings: [] };
                }
                if (route === 'projects.list') {
                  return { projects: state.projectsList };
                }
                if (route === 'projects.get') {
                  const id = typeof opts?.input?.id === 'string' ? opts.input.id : '';
                  return state.projectsById.get(id) ?? null;
                }
                if (route === 'crm.deals.get') {
                  const dealId = typeof opts?.input?.dealId === 'string' ? opts.input.dealId : '';
                  return state.dealsById.get(dealId) ?? null;
                }
                if (route === 'crm.deals.byParty') {
                  const partyId = typeof opts?.input?.partyId === 'string' ? opts.input.partyId : '';
                  return state.dealsByParty.get(partyId) ?? [];
                }
                if (route === 'crm.parties.search') {
                  return state.partySearch(opts?.input as { q: string; limit: number });
                }
                return {};
              },
            };
          };
        }
        // Test proxy aligns queryOptions().queryKey and queryKey()/key() to the same `[...path, input]` shape
        // so invalidateQueries assertions verify exact scoped arguments passed to oRPC queryKey helpers.
        if (prop === 'queryKey' || prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          return async (input: Record<string, unknown>) => {
            const route = path.join('.');
            if (route === 'meetings.links.add') {
              state.addCalls.push(input);
              if (state.addGate) await state.addGate.promise;
              if (state.addNextError !== null) {
                const err = state.addNextError;
                state.addNextError = null;
                throw err;
              }
              return makeLink({
                id: `added-${state.addCalls.length}`,
                meetingId: String(input.meetingId ?? MEETING_1),
                kind: (input.kind as MeetingLink['kind']) ?? 'party',
                targetId: String(input.targetId ?? ''),
              });
            }
            if (route === 'meetings.links.remove') {
              state.removeCalls.push(input);
              if (state.removeGate) await state.removeGate.promise;
              if (state.removeNextError !== null) {
                const err = state.removeNextError;
                state.removeNextError = null;
                throw err;
              }
              return { meetingId: input.meetingId, linkId: input.linkId, removed: true };
            }
            return {};
          };
        }
        return makeApi([...path, prop]);
      },
    });

  const apiProxy = makeApi([]);
  return {
    orpc: apiProxy,
    client: apiProxy,
    queryClient: state.queryClient,
    errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  };
});

// Install scoped DOM before loading react-dom/client so React 19 binds input/change/submit handlers cleanly on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingLinks } = await import('../src/components/meeting-links.tsx');
const { setOrgModules } = await import('../src/lib/org-modules.ts');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function typeInput(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode, nextValue: string): void {
  valueSetter.call(node, nextValue);
  for (const opt of node.querySelectorAll('option')) {
    opt.selected = opt.value === nextValue;
  }
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function closestForm(node: FakeDomNode): FakeDomNode {
  let cur: FakeDomNode | null = node;
  while (cur && cur.tagName !== 'FORM') cur = cur.parentNode;
  if (!cur) throw new Error('Expected ancestor FORM');
  return cur;
}

function submitFormOf(node: FakeDomNode): void {
  closestForm(node).dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 80): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function seedMeetingScopedCaches(meetingId: string, links: MeetingLink[]): void {
  state.linksByMeeting.set(meetingId, links);
  state.queryClient.setQueryData(['meetings', 'links', 'list', { meetingId }], links);
  state.queryClient.setQueryData(
    ['meetings', 'links', 'suggest', { meetingId }],
    state.suggestByMeeting.get(meetingId) ?? { tainted: true, ai: 'off', parties: [], deals: [] },
  );
  state.queryClient.setQueryData(['meetings', 'salesInsight', 'status', { meetingId }], {
    available: false,
    enabled: false,
    reason: 'off',
    deal: null,
  });
  state.queryClient.setQueryData(['meetings', 'series', 'contextHistory', { meetingId }], {
    scopes: [],
    meetings: [],
  });
}

describe('MeetingLinks interactive resilience (#10119)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.queryClient.clear();
    state.linksByMeeting.clear();
    state.suggestByMeeting.clear();
    state.projectsList = [
      { id: PROJECT_1, name: 'ERP Rollout' },
      { id: PROJECT_2, name: 'Q4 Audit' },
    ];
    state.projectsById.clear();
    state.projectsById.set(PROJECT_1, { id: PROJECT_1, name: 'ERP Rollout' });
    state.dealsById.clear();
    state.dealsById.set(DEAL_1, { id: DEAL_1, title: 'Accounting Retainer', partyName: 'Acme Corp' });
    state.dealsByParty.clear();
    state.dealsByParty.set(PARTY_1, [{ id: DEAL_1, title: 'Accounting Retainer', partyName: 'Acme Corp' }]);
    state.fetches = [];
    state.addCalls = [];
    state.addGate = null;
    state.addNextError = null;
    state.removeCalls = [];
    state.removeGate = null;
    state.removeNextError = null;
    state.partySearch.mockReset();
    state.partySearch.mockResolvedValue([]);
    setOrgModules(['kernel', 'meetings', 'crm', 'projects']);
    setActiveLocale('en');
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    state.addGate?.resolve();
    state.removeGate?.resolve();
    await domHarness.teardownScopedDom();
    setOrgModules(null);
    setActiveLocale('vi');
  });

  async function mountNode(initial: ReactNode): Promise<{ container: FakeDomNode; rerender: (next: ReactNode) => Promise<void> }> {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root: Root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const renderNode = async (node: ReactNode) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.queryClient}>
            <IntlProvider locale="en" timeZone="Asia/Ho_Chi_Minh" messages={catalog('en')}>
              {node}
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
    };
    await renderNode(initial);
    return { container, rerender: renderNode };
  }

  it('scopes cache invalidations strictly to targetMeetingId and target record, preserving other meetings even when switching mid-flight', async () => {
    seedMeetingScopedCaches(MEETING_1, [makeLink({ id: LINK_1, meetingId: MEETING_1, kind: 'party', targetId: PARTY_1, label: 'Acme Corp' })]);
    seedMeetingScopedCaches(MEETING_2, [makeLink({ id: LINK_2, meetingId: MEETING_2, kind: 'party', targetId: PARTY_2, label: 'Beta Ltd' })]);
    state.queryClient.setQueryData(['meetings', 'links', 'byTarget', { kind: 'project', targetId: PROJECT_1 }], []);
    state.queryClient.setQueryData(['meetings', 'links', 'byTarget', { kind: 'project', targetId: PROJECT_2 }], []);
    state.queryClient.setQueryData(['meetings', 'links', 'projectCard', { projectId: PROJECT_1 }], []);
    state.queryClient.setQueryData(['meetings', 'links', 'projectCard', { projectId: PROJECT_2 }], []);

    const invalidateSpy = vi.spyOn(state.queryClient, 'invalidateQueries');
    const { container, rerender } = await mountNode(<MeetingLinks meetingId={MEETING_1} isRecorder />);
    await waitUntil(() => container.querySelector('[data-testid="link-project"]') !== null, 'project selector rendered');

    const projectSelect = container.querySelector('[data-testid="link-project"]')!;
    await act(async () => {
      setSelectValue(projectSelect, PROJECT_1);
    });

    state.addGate = deferred<void>();
    await act(async () => {
      submitFormOf(projectSelect);
    });
    await waitUntil(() => state.addCalls.length === 1, 'project link mutation started');

    // Switch to MEETING_2 while MEETING_1 mutation is still in flight.
    await rerender(<MeetingLinks meetingId={MEETING_2} isRecorder />);
    await waitUntil(() => container.textContent.includes('Beta Ltd'), 'switched to MEETING_2');

    await act(async () => {
      state.addGate!.resolve();
    });
    state.addGate = null;
    await waitUntil(() => invalidateSpy.mock.calls.length === 6, 'scoped invalidations fired');

    const invalidatedKeys = invalidateSpy.mock.calls.map((call) => call[0]?.queryKey);
    expect(invalidatedKeys).toEqual([
      ['meetings', 'links', 'list', { meetingId: MEETING_1 }],
      ['meetings', 'links', 'suggest', { meetingId: MEETING_1 }],
      ['meetings', 'salesInsight', 'status', { meetingId: MEETING_1 }],
      ['meetings', 'series', 'contextHistory', { meetingId: MEETING_1 }],
      ['meetings', 'links', 'byTarget', { kind: 'project', targetId: PROJECT_1 }],
      ['meetings', 'links', 'projectCard', { projectId: PROJECT_1 }],
    ]);

    // Mutated target reverse-lookup caches were invalidated; unrelated meeting and project caches stay valid.
    expect(state.queryClient.getQueryState(['meetings', 'links', 'byTarget', { kind: 'project', targetId: PROJECT_1 }])?.isInvalidated).toBe(true);
    expect(state.queryClient.getQueryState(['meetings', 'links', 'projectCard', { projectId: PROJECT_1 }])?.isInvalidated).toBe(true);
    for (const key of [
      ['meetings', 'links', 'list', { meetingId: MEETING_2 }],
      ['meetings', 'links', 'suggest', { meetingId: MEETING_2 }],
      ['meetings', 'salesInsight', 'status', { meetingId: MEETING_2 }],
      ['meetings', 'series', 'contextHistory', { meetingId: MEETING_2 }],
      ['meetings', 'links', 'byTarget', { kind: 'project', targetId: PROJECT_2 }],
      ['meetings', 'links', 'projectCard', { projectId: PROJECT_2 }],
    ]) {
      expect(state.queryClient.getQueryState(key)?.isInvalidated).toBe(false);
    }
    // Status banner from MEETING_1 must not leak into MEETING_2.
    expect(container.querySelector('[data-testid="meeting-links-status"]')?.textContent ?? '').toBe('');
  });

  it('blocks rapid double-submits, prevents concurrent cross-form mutations, disables controls, and clears stale banners on retry', async () => {
    state.suggestByMeeting.set(MEETING_1, {
      tainted: true,
      ai: 'off',
      parties: [{ partyId: PARTY_2, name: 'Minh Anh Co', mentions: 2, invited: true }],
      deals: [{ dealId: DEAL_2, title: 'Cloud Plan', partyId: PARTY_2, partyName: 'Minh Anh Co', invited: false }],
    });
    seedMeetingScopedCaches(MEETING_1, [
      makeLink({ id: LINK_1, meetingId: MEETING_1, kind: 'party', targetId: PARTY_1, label: 'Acme Corp' }),
    ]);

    const { container } = await mountNode(<MeetingLinks meetingId={MEETING_1} isRecorder />);
    await waitUntil(
      () =>
        container.querySelector('[data-testid="link-project"]') !== null &&
        container.querySelector('[data-testid="link-deal"]') !== null &&
        container.querySelector('[data-testid="suggested-party"]') !== null,
      'all link controls rendered',
    );

    const projectSelect = container.querySelector('[data-testid="link-project"]')!;
    const dealSelect = container.querySelector('[data-testid="link-deal"]')!;
    const removeBtn = container.querySelector('[data-testid="meeting-link"]')!.querySelector('button')!;
    const suggestedPartyBtn = container.querySelector('[data-testid="suggested-party"]')!.querySelector('button')!;
    const dismissBtn = container.querySelector('[data-testid="suggested-links-dismiss"]')!;

    // 1. AddProject: rapid double-submit + concurrent Remove/Suggested/AddDeal click in the same frame -> only 1 RPC.
    await act(async () => {
      setSelectValue(projectSelect, PROJECT_1);
      setSelectValue(dealSelect, DEAL_1);
    });
    state.addGate = deferred<void>();
    state.addNextError = new Error('Project link temporary failure');
    await act(async () => {
      submitFormOf(projectSelect);
      submitFormOf(projectSelect);
      submitFormOf(dealSelect);
      clickNode(removeBtn);
      clickNode(suggestedPartyBtn);
    });
    await waitUntil(() => state.addCalls.length === 1, 'single AddProject call dispatched');
    expect(state.addCalls).toHaveLength(1);
    expect(state.addCalls[0]).toEqual({ meetingId: MEETING_1, kind: 'project', targetId: PROJECT_1 });
    expect(state.removeCalls).toHaveLength(0);
    // All interactive controls disabled while busy.
    expect(projectSelect.disabled).toBe(true);
    expect(dealSelect.disabled).toBe(true);
    expect(removeBtn.disabled).toBe(true);
    expect(suggestedPartyBtn.disabled).toBe(true);
    expect(dismissBtn.disabled).toBe(true);

    // Reject first AddProject call -> error banner displays.
    await act(async () => {
      state.addGate!.resolve();
    });
    state.addGate = null;
    await waitUntil(() => container.textContent.includes('Project link temporary failure'), 'error banner shown');

    // Retry AddProject -> stale error banner clears synchronously while in flight, then success banner displays.
    state.addGate = deferred<void>();
    await act(async () => {
      submitFormOf(projectSelect);
    });
    await waitUntil(() => state.addCalls.length === 2, 'retry AddProject dispatched');
    expect(container.textContent).not.toContain('Project link temporary failure');

    await act(async () => {
      state.addGate!.resolve();
    });
    state.addGate = null;
    await waitUntil(
      () => container.querySelector('[data-testid="meeting-links-status"]')?.textContent.includes(en.meetings.links.workbench.projectLinked) === true,
      'project linked status shown',
    );

    // 2. AddDeal: rapid double-submit fires once and clears prior status banner immediately while pending.
    await act(async () => {
      setSelectValue(dealSelect, DEAL_1);
    });
    state.addGate = deferred<void>();
    await act(async () => {
      submitFormOf(dealSelect);
      submitFormOf(dealSelect);
    });
    await waitUntil(() => state.addCalls.length === 3, 'single AddDeal call dispatched');
    expect(state.addCalls).toHaveLength(3);
    expect(state.addCalls[2]).toEqual({ meetingId: MEETING_1, kind: 'deal', targetId: DEAL_1 });
    expect(container.querySelector('[data-testid="meeting-links-status"]')?.textContent ?? '').toBe('');
    await act(async () => {
      state.addGate!.resolve();
    });
    state.addGate = null;
    await waitUntil(
      () => container.querySelector('[data-testid="meeting-links-status"]')?.textContent.includes(en.meetings.links.workbench.dealLinked) === true,
      'deal linked status shown',
    );

    // 3. Suggested: rapid double-click fires once.
    state.addGate = deferred<void>();
    await act(async () => {
      clickNode(suggestedPartyBtn);
      clickNode(suggestedPartyBtn);
    });
    await waitUntil(() => state.addCalls.length === 4, 'single Suggested call dispatched');
    expect(state.addCalls).toHaveLength(4);
    expect(state.addCalls[3]).toEqual({ meetingId: MEETING_1, kind: 'party', targetId: PARTY_2 });
    await act(async () => {
      state.addGate!.resolve();
    });
    state.addGate = null;
    await waitUntil(() => !removeBtn.disabled, 'mutation lock released after Suggested');

    // 4. Remove: rapid double-click fires once and locks add controls while pending.
    state.removeGate = deferred<void>();
    await act(async () => {
      clickNode(removeBtn);
      clickNode(removeBtn);
    });
    await waitUntil(() => state.removeCalls.length === 1, 'single Remove call dispatched');
    expect(state.removeCalls).toHaveLength(1);
    expect(state.removeCalls[0]).toEqual({ meetingId: MEETING_1, linkId: LINK_1 });
    expect(projectSelect.disabled).toBe(true);
    expect(dealSelect.disabled).toBe(true);
    expect(suggestedPartyBtn.disabled).toBe(true);
    await act(async () => {
      state.removeGate!.resolve();
    });
    state.removeGate = null;
    await waitUntil(
      () => container.querySelector('[data-testid="meeting-links-status"]')?.textContent.includes(en.meetings.links.workbench.removedStatus) === true,
      'removed status shown',
    );
  });

  it('guards AddParty rapid double-clicks, surfaces search errors with retry, and hides stale results during debounce', async () => {
    seedMeetingScopedCaches(MEETING_1, []);
    const { container } = await mountNode(<MeetingLinks meetingId={MEETING_1} isRecorder />);
    await waitUntil(() => container.querySelector('[data-testid="link-party-search"]') !== null, 'search box rendered');

    vi.useFakeTimers();
    const searchInput = container.querySelector('[data-testid="link-party-search"]')!;

    // 1. Search "Ac" succeeds -> renders hit.
    state.partySearch.mockResolvedValueOnce([{ id: PARTY_3, name: 'Acme Vietnam' }]);
    await act(async () => {
      typeInput(searchInput, 'Ac');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
      await flushMicrotasks();
    });
    expect(container.querySelectorAll('[data-testid="link-party-hit"]')).toHaveLength(1);
    expect(container.textContent).toContain('Acme Vietnam');

    // 2. Rapid double-click on AddParty button fires at most 1 RPC.
    const addPartyBtn = container.querySelector('[data-testid="link-party-hit"]')!.querySelector('button')!;
    state.addGate = deferred<void>();
    await act(async () => {
      clickNode(addPartyBtn);
      clickNode(addPartyBtn);
      await flushMicrotasks();
    });
    expect(state.addCalls).toHaveLength(1);
    expect(state.addCalls[0]).toEqual({ meetingId: MEETING_1, kind: 'party', targetId: PARTY_3 });
    expect(addPartyBtn.disabled).toBe(true);
    await act(async () => {
      state.addGate!.resolve();
      await flushMicrotasks();
    });
    state.addGate = null;
    // Allow debounced query to settle back to '' after AddParty clears the input on success.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
      await flushMicrotasks();
    });

    // 3. Search "Ax", then edit to "Be" without advancing 300ms -> stale "Acme Vietnam" must hide immediately.
    state.partySearch.mockResolvedValueOnce([{ id: PARTY_3, name: 'Acme Vietnam' }]);
    await act(async () => {
      typeInput(searchInput, 'Ax');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
      await flushMicrotasks();
    });
    expect(container.querySelectorAll('[data-testid="link-party-hit"]')).toHaveLength(1);

    // During 300ms debounce window for "Be", q.trim() !== debounced query.
    state.partySearch.mockRejectedValueOnce(new Error('CRM search unavailable'));
    await act(async () => {
      typeInput(searchInput, 'Be');
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="link-party-hit"]')).toBeNull();
    expect(container.querySelector('[data-testid="link-party-empty"]')).toBeNull();
    expect(container.querySelector('[data-testid="link-party-loading"]')).not.toBeNull();

    // 4. Debounce settles -> CRM search fails -> renders ErrorText + Retry button and never renders empty state.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
      await flushMicrotasks();
    });
    const errorBox = container.querySelector('[data-testid="link-party-error"]');
    expect(errorBox).not.toBeNull();
    expect(errorBox?.textContent).toContain('CRM search unavailable');
    expect(searchInput.getAttribute('aria-invalid')).toBe('true');
    expect(container.querySelector('[data-testid="link-party-empty"]')).toBeNull();
    const retryBtn = container.querySelector('[data-testid="link-party-retry"]');
    expect(retryBtn).not.toBeNull();
    expect(retryBtn?.className).toContain('max-md:min-h-11');

    // 5. Clicking Retry recovers and displays fresh results.
    state.partySearch.mockResolvedValueOnce([{ id: PARTY_2, name: 'Beta Trading' }]);
    await act(async () => {
      clickNode(retryBtn!);
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="link-party-error"]')).toBeNull();
    expect(container.textContent).toContain('Beta Trading');

    // 6. Error also clears immediately on next edit during debounce.
    state.partySearch.mockRejectedValueOnce(new Error('Temporary gateway error'));
    await act(async () => {
      typeInput(searchInput, 'Ga');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="link-party-error"]')?.textContent).toContain('Temporary gateway error');

    state.partySearch.mockResolvedValueOnce([{ id: PARTY_1, name: 'Gamma Studio' }]);
    await act(async () => {
      typeInput(searchInput, 'Gamma');
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="link-party-error"]')).toBeNull();
    expect(container.querySelector('[data-testid="link-party-loading"]')).not.toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
      await flushMicrotasks();
    });
    expect(container.textContent).toContain('Gamma Studio');
  });

  it('reacts to runtime org module toggles without reloading the page', async () => {
    // Start with both CRM and Projects disabled.
    setOrgModules(['kernel', 'meetings']);
    state.suggestByMeeting.set(MEETING_1, {
      tainted: true,
      ai: 'off',
      parties: [{ partyId: PARTY_2, name: 'Minh Anh Co', mentions: 1, invited: false }],
      deals: [],
    });
    state.linksByMeeting.set(MEETING_1, [
      makeLink({ id: LINK_1, meetingId: MEETING_1, kind: 'party', targetId: PARTY_1, label: 'Acme Corp' }),
    ]);

    const { container, rerender } = await mountNode(<MeetingLinks meetingId={MEETING_1} isRecorder />);
    await waitUntil(() => container.textContent.includes('Acme Corp'), 'initial link rendered');

    // CRM and Projects pickers/queries remain off while disabled.
    expect(container.querySelector('[data-testid="link-party-search"]')).toBeNull();
    expect(container.querySelector('[data-testid="link-deal"]')).toBeNull();
    expect(container.querySelector('[data-testid="link-project"]')).toBeNull();
    expect(container.querySelector('[data-testid="suggested-links"]')).toBeNull();
    expect(state.fetches).not.toContain('projects.list');
    expect(state.fetches).not.toContain('crm.deals.byParty');
    expect(state.fetches).not.toContain('meetings.links.suggest');

    // Enable CRM and Projects at runtime -> pickers and queries activate reactively.
    await act(async () => {
      setOrgModules(['kernel', 'meetings', 'crm', 'projects']);
    });
    await waitUntil(
      () =>
        container.querySelector('[data-testid="link-party-search"]') !== null &&
        container.querySelector('[data-testid="link-deal"]') !== null &&
        container.querySelector('[data-testid="link-project"]') !== null &&
        container.querySelector('[data-testid="suggested-links"]') !== null,
      'CRM and Projects controls appeared reactively',
    );
    expect(state.fetches).toContain('projects.list');
    expect(state.fetches).toContain('crm.deals.byParty');
    expect(state.fetches).toContain('meetings.links.suggest');

    // Disabling CRM and Projects at runtime hides pickers and suggestions immediately.
    await act(async () => {
      setOrgModules(['kernel', 'meetings']);
    });
    expect(container.querySelector('[data-testid="link-party-search"]')).toBeNull();
    expect(container.querySelector('[data-testid="link-deal"]')).toBeNull();
    expect(container.querySelector('[data-testid="link-project"]')).toBeNull();
    expect(container.querySelector('[data-testid="suggested-links"]')).toBeNull();

    // Also verify DealName and ProjectName reactively fetch when links contain deal and project targets.
    state.linksByMeeting.set(MEETING_2, [
      makeLink({ id: LINK_2, meetingId: MEETING_2, kind: 'deal', targetId: DEAL_1, label: null }),
      makeLink({ id: LINK_3, meetingId: MEETING_2, kind: 'project', targetId: PROJECT_1, label: null }),
    ]);
    await rerender(<MeetingLinks meetingId={MEETING_2} isRecorder={false} />);
    await waitUntil(() => container.querySelectorAll('[data-testid="meeting-link"]').length === 2, 'deal and project links rendered');
    expect(container.textContent).not.toContain('Accounting Retainer');
    expect(container.textContent).not.toContain('ERP Rollout');

    await act(async () => {
      setOrgModules(['kernel', 'meetings', 'crm', 'projects']);
    });
    await waitUntil(
      () => container.textContent.includes('Accounting Retainer (Acme Corp)') && container.textContent.includes('ERP Rollout'),
      'DealName and ProjectName resolved reactively',
    );

    // Disabling CRM and Projects at runtime hides resolved deal/project names cleanly.
    await act(async () => {
      setOrgModules(['kernel', 'meetings']);
    });
    expect(container.textContent).not.toContain('Accounting Retainer');
    expect(container.textContent).not.toContain('ERP Rollout');
  });
});
