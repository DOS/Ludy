// SPDX-License-Identifier: AGPL-3.0-only
// Hardening regression tests for MeetingLinks (#11557): org-switch and recorder fencing,
// useId()-scoped DOM IDs across sibling instances, locked Retry recovery on links.isError,
// Unicode/search hygiene, safe kindLabelOf fallback, synchronous copy lock, and mobile targets.
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MeetingLink } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_1 = '00000000-0000-4000-8000-000000011557';
const MEETING_2 = '00000000-0000-4000-8000-000000011558';
const PARTY_1 = '00000000-0000-4000-8000-000000021557';
const PARTY_2 = '00000000-0000-4000-8000-000000021558';
const DEAL_1 = '00000000-0000-4000-8000-000000031557';
const PROJECT_1 = '00000000-0000-4000-8000-000000041557';
const LINK_1 = '00000000-0000-4000-8000-000000051557';
const LINK_2 = '00000000-0000-4000-8000-000000051558';
const LINK_3 = '00000000-0000-4000-8000-000000051559';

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
  createdAt: '2026-12-22T00:00:00.000Z',
  ...over,
});

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  linksHandler: null as ((meetingId: string) => Promise<MeetingLink[]>) | null,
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
                const meetingId = typeof opts?.input?.meetingId === 'string' ? opts.input.meetingId : '';
                if (route === 'meetings.links.list') {
                  if (state.linksHandler) return state.linksHandler(meetingId);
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

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingLinks, PARTY_SEARCH_MAX_CHARS, sanitizeLinkText, sanitizePartySearchQuery } = await import(
  '../src/components/meeting-links.tsx'
);
const { setCurrentOrg } = await import('../src/lib/http-fetch.ts');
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

function stubClipboard(writeText: (text: string) => Promise<void>): void {
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { writeText } },
  });
}

describe('MeetingLinks Unicode & search query helpers (#11557)', () => {
  it('strips C0/C1 controls, BiDi overrides, invisible fillers, and lone surrogates while preserving Vietnamese NFC and emoji sequences', () => {
    expect(sanitizeLinkText('\u202ECông\u200B ty\u0007 \u0085Acme\u009F\u2800\u3164\uFFA0\u115F\u1160')).toBe('Công ty Acme');
    expect(sanitizeLinkText('Co\u0302ng ty A\u0301 Cha\u0302u')).toBe('Công ty Á Châu');
    expect(sanitizeLinkText('\u200B\u200C\u200D\u202E\uFE0F\u2800\u3164')).toBe('');
    expect(sanitizeLinkText('Line1\nLine2\t\rLine3')).toBe('Line1 Line2 Line3');
    expect(sanitizeLinkText('Team 👨‍👩‍👧 🏴󠁧󠁢󠁥󠁮󠁧󠁿')).toBe('Team 👨‍👩‍👧 🏴󠁧󠁢󠁥󠁮󠁧󠁿');
    expect(sanitizeLinkText(`bad\uD800surrogate`)).toBe('badsurrogate');
  });

  it('rejects invisible-only search queries and caps queries at PARTY_SEARCH_MAX_CHARS UTF-16 units without splitting surrogate pairs', () => {
    expect(sanitizePartySearchQuery('\u200B\u200B')).toBe('');
    expect(sanitizePartySearchQuery('\u202E\u2800\u3164\u0000')).toBe('');
    expect(sanitizePartySearchQuery(' \u202EAc\u200B ')).toBe('Ac');
    const longEmoji = '😀'.repeat(PARTY_SEARCH_MAX_CHARS + 20);
    const capped = sanitizePartySearchQuery(longEmoji);
    expect(capped.length).toBeLessThanOrEqual(PARTY_SEARCH_MAX_CHARS);
    expect(Array.from(capped)).toHaveLength(PARTY_SEARCH_MAX_CHARS / 2);
    expect(capped).not.toMatch(/\p{Cs}/u);
  });
});

describe('MeetingLinks interactive hardening (#11557)', () => {
  const domHarness = createScopedDomHarness();
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  beforeEach(() => {
    state.queryClient.clear();
    state.linksHandler = null;
    state.linksByMeeting.clear();
    state.suggestByMeeting.clear();
    state.projectsList = [{ id: PROJECT_1, name: 'ERP Rollout' }];
    state.projectsById.clear();
    state.projectsById.set(PROJECT_1, { id: PROJECT_1, name: 'ERP Rollout' });
    state.dealsById.clear();
    state.dealsById.set(DEAL_1, { id: DEAL_1, title: 'Accounting Retainer', partyName: 'Acme Corp' });
    state.dealsByParty.clear();
    state.dealsByParty.set(PARTY_1, [{ id: DEAL_1, title: 'Accounting Retainer', partyName: 'Acme Corp' }]);
    state.addCalls = [];
    state.addGate = null;
    state.addNextError = null;
    state.removeCalls = [];
    state.removeGate = null;
    state.removeNextError = null;
    state.partySearch.mockReset();
    state.partySearch.mockResolvedValue([]);
    setCurrentOrg('org-alpha');
    state.queryClient.setQueryData(['org', 'get'], { orgId: 'org-alpha-id', role: 'owner' });
    setOrgModules(['kernel', 'meetings', 'crm', 'projects']);
    setActiveLocale('en');
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    state.addGate?.resolve();
    state.removeGate?.resolve();
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    }
    await domHarness.teardownScopedDom();
    setCurrentOrg(null);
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
          <StrictMode>
            <QueryClientProvider client={state.queryClient}>
              <IntlProvider locale="en" timeZone="Asia/Ho_Chi_Minh" messages={catalog('en')}>
                {node}
              </IntlProvider>
            </QueryClientProvider>
          </StrictMode>,
        );
      });
    };
    await renderNode(initial);
    return { container, rerender: renderNode };
  }

  it('resets local state on org switch and fences stale mutations from cross-org invalidations or error/status leaks', async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    stubClipboard(writeText);

    state.linksByMeeting.set(MEETING_1, [makeLink({ id: LINK_1, meetingId: MEETING_1, label: 'Alpha Contact' })]);
    const invalidateSpy = vi.spyOn(state.queryClient, 'invalidateQueries');

    const { container, rerender } = await mountNode(<MeetingLinks meetingId={MEETING_1} isRecorder />);
    await waitUntil(
      () =>
        container.querySelector('[data-testid="link-project"]') !== null &&
        container.querySelector('[data-testid="link-party-search"]') !== null &&
        container.querySelector('[data-testid="meeting-links-copy"]') !== null,
      'controls rendered in org-alpha',
    );

    const searchInput = container.querySelector('[data-testid="link-party-search"]')!;
    const projectSelect = container.querySelector('[data-testid="link-project"]')!;
    const copyBtn = container.querySelector('[data-testid="meeting-links-copy"]')!;

    await act(async () => {
      typeInput(searchInput, 'Alpha query');
      setSelectValue(projectSelect, PROJECT_1);
      clickNode(copyBtn);
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-links-status"]')?.textContent).toContain(en.meetings.links.workbench.copiedStatus);

    // Start an AddProject mutation in org-alpha and hold it in flight.
    state.addGate = deferred<void>();
    await act(async () => {
      submitFormOf(projectSelect);
    });
    await waitUntil(() => state.addCalls.length === 1, 'org-alpha mutation dispatched');

    // Switch org: clear QueryClient cache + switch active org slug and org.get orgId.
    state.linksByMeeting.set(MEETING_1, [makeLink({ id: LINK_2, meetingId: MEETING_1, label: 'Beta Contact' })]);
    await act(async () => {
      setCurrentOrg('org-beta');
      state.queryClient.clear();
      state.queryClient.setQueryData(['org', 'get'], { orgId: 'org-beta-id', role: 'owner' });
    });
    await rerender(<MeetingLinks meetingId={MEETING_1} isRecorder />);
    await waitUntil(() => container.textContent.includes('Beta Contact'), 'switched to org-beta');

    // Local form state and copy feedback were reset by org-scoped key remount.
    expect(container.querySelector('[data-testid="link-party-search"]')?.value).toBe('');
    expect(container.querySelector('[data-testid="link-project"]')?.value).toBe('');
    expect(container.querySelector('[data-testid="meeting-links-status"]')?.textContent ?? '').toBe('');
    expect(container.querySelector('[data-testid="meeting-links-copy"]')?.textContent).toContain(en.meetings.links.workbench.copyContext);

    // Resolve stale org-alpha mutation -> zero cross-org invalidations and zero status leaks.
    invalidateSpy.mockClear();
    await act(async () => {
      state.addGate!.resolve();
      await flushMicrotasks();
    });
    state.addGate = null;
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="meeting-links-status"]')?.textContent ?? '').toBe('');
  });

  it('fences recorder downgrades so stale in-flight remove mutations never leak errors or status into reader mode', async () => {
    state.linksByMeeting.set(MEETING_1, [makeLink({ id: LINK_1, meetingId: MEETING_1, label: 'Acme Corp' })]);
    const { container, rerender } = await mountNode(<MeetingLinks meetingId={MEETING_1} isRecorder />);
    await waitUntil(() => container.querySelector('[data-testid="meeting-link"]')?.querySelector('button') != null, 'remove button rendered');

    const removeBtn = container.querySelector('[data-testid="meeting-link"]')!.querySelector('button')!;
    state.removeGate = deferred<void>();
    state.removeNextError = new Error('Recorder permission revoked');
    await act(async () => {
      clickNode(removeBtn);
    });
    await waitUntil(() => state.removeCalls.length === 1, 'remove call started');

    // Downgrade from recorder to reader mid-flight.
    await rerender(<MeetingLinks meetingId={MEETING_1} isRecorder={false} />);
    expect(container.querySelector('[data-testid="meeting-link"]')?.querySelector('button')).toBeNull();

    // Reject stale remove mutation -> must not render recorder error or status in reader view.
    await act(async () => {
      state.removeGate!.resolve();
      await flushMicrotasks();
    });
    state.removeGate = null;
    expect(container.textContent).not.toContain('Recorder permission revoked');
    expect(container.querySelector('[data-testid="meeting-links-status"]')?.textContent ?? '').toBe('');
  });

  it('uses distinct useId()-scoped DOM IDs across sibling MeetingLinks cards and returns Suggested dismiss focus to its own search input', async () => {
    state.linksByMeeting.set(MEETING_1, [makeLink({ id: LINK_1, meetingId: MEETING_1, targetId: PARTY_1, label: 'Acme Corp' })]);
    state.linksByMeeting.set(MEETING_2, [makeLink({ id: LINK_2, meetingId: MEETING_2, targetId: PARTY_1, label: 'Acme Corp' })]);
    state.suggestByMeeting.set(MEETING_1, {
      tainted: true,
      ai: 'off',
      parties: [{ partyId: PARTY_2, name: 'Suggested One', mentions: 1, invited: false }],
      deals: [],
    });
    state.suggestByMeeting.set(MEETING_2, {
      tainted: true,
      ai: 'off',
      parties: [{ partyId: PARTY_2, name: 'Suggested Two', mentions: 1, invited: false }],
      deals: [],
    });

    const { container } = await mountNode(
      <div>
        <MeetingLinks meetingId={MEETING_1} isRecorder />
        <MeetingLinks meetingId={MEETING_2} isRecorder />
      </div>,
    );
    await waitUntil(
      () =>
        container.querySelectorAll('[data-testid="link-project"]').length === 2 &&
        container.querySelectorAll('[data-testid="link-deal"]').length === 2 &&
        container.querySelectorAll('[data-testid="link-party-search"]').length === 2,
      'both cards rendered all controls',
    );

    const projectSelects = container.querySelectorAll('[data-testid="link-project"]');
    const dealSelects = container.querySelectorAll('[data-testid="link-deal"]');
    const searchInputs = container.querySelectorAll('[data-testid="link-party-search"]');

    // No hardcoded IDs and zero duplicate IDs across sibling instances.
    const allIds = [...projectSelects, ...dealSelects, ...searchInputs].map((el) => el.getAttribute('id') ?? '');
    for (const id of allIds) {
      expect(id.length).toBeGreaterThan(0);
      expect(id).not.toBe('link-project');
      expect(id).not.toBe('link-deal');
      expect(id).not.toBe('link-party-search');
    }
    expect(new Set(allIds).size).toBe(allIds.length);

    // Every control has a matching <label for="..."> binding.
    const labels = container.querySelectorAll('label');
    const labelFors = new Set(labels.map((l) => l.getAttribute('for') ?? ''));
    for (const id of allIds) {
      expect(labelFors.has(id)).toBe(true);
    }

    // Dismissing Suggested in card 2 focuses card 2's scoped search input, not card 1's.
    const dismissButtons = container.querySelectorAll('[data-testid="suggested-links-dismiss"]');
    expect(dismissButtons).toHaveLength(2);
    const rafCallbacks: Array<() => void> = [];
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      rafCallbacks.push(() => cb(0));
      return rafCallbacks.length;
    });
    const focus1 = vi.spyOn(searchInputs[0]!, 'focus');
    const focus2 = vi.spyOn(searchInputs[1]!, 'focus');
    await act(async () => {
      clickNode(dismissButtons[1]!);
    });
    for (const cb of rafCallbacks) cb();
    expect(focus1).not.toHaveBeenCalled();
    expect(focus2).toHaveBeenCalledTimes(1);

    // Trigger AddParty error on both cards and verify scoped aria-describedby IDs are unique.
    vi.useFakeTimers();
    state.partySearch.mockRejectedValue(new Error('Search down'));
    await act(async () => {
      typeInput(searchInputs[0]!, 'Ab');
      typeInput(searchInputs[1]!, 'Cd');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
      await flushMicrotasks();
    });
    const desc0 = searchInputs[0]!.getAttribute('aria-describedby') ?? '';
    const desc1 = searchInputs[1]!.getAttribute('aria-describedby') ?? '';
    expect(desc0).not.toBe('');
    expect(desc1).not.toBe('');
    expect(desc0).not.toBe('link-party-search-error');
    expect(desc1).not.toBe('link-party-search-error');
    expect(desc0).not.toBe(desc1);
    const errorBoxes = container.querySelectorAll('[data-testid="link-party-error"]');
    expect(errorBoxes[0]?.querySelector('[role="alert"]')?.getAttribute('id')).toBe(desc0);
    expect(errorBoxes[1]?.querySelector('[role="alert"]')?.getAttribute('id')).toBe(desc1);
  });

  it('hides empty-state text on links.isError, renders a synchronously locked Retry button, and recovers on retry', async () => {
    let calls = 0;
    let retryGate: Deferred<MeetingLink[]> | null = null;
    state.linksHandler = async () => {
      calls += 1;
      if (calls === 1) throw new Error('Links query failed');
      if (retryGate) return retryGate.promise;
      return [makeLink({ id: LINK_1, meetingId: MEETING_1, label: 'Recovered Contact' })];
    };

    const { container } = await mountNode(<MeetingLinks meetingId={MEETING_1} isRecorder={false} />);
    await waitUntil(() => container.querySelector('[data-testid="meeting-links-error"]') !== null, 'links error box rendered');

    expect(container.querySelector('[data-testid="meeting-links-error"]')?.textContent).toContain('Links query failed');
    // Misleading empty-state copy must stay hidden while links.isError is true.
    expect(container.textContent).not.toContain(en.meetings.links.none);

    const retryBtn = container.querySelector('[data-testid="meeting-links-retry"]')!;
    expect(retryBtn.className).toContain('max-md:min-h-11');

    // Rapid double-click on Retry dispatches at most one refetch and disables button while pending.
    retryGate = deferred<MeetingLink[]>();
    await act(async () => {
      clickNode(retryBtn);
      clickNode(retryBtn);
    });
    expect(calls).toBe(2);
    expect(retryBtn.disabled).toBe(true);

    await act(async () => {
      retryGate!.resolve([makeLink({ id: LINK_1, meetingId: MEETING_1, label: 'Recovered Contact' })]);
      await flushMicrotasks();
    });
    retryGate = null;

    await waitUntil(() => container.textContent.includes('Recovered Contact'), 'recovered links rendered');
    expect(container.querySelector('[data-testid="meeting-links-error"]')).toBeNull();
  });

  it('blocks invisible-only searches, caps long searches, strips unsafe Unicode in UI/ARIA/toast/copy, handles unknown kinds, and locks copy re-entry', async () => {
    const copyGate = deferred<void>();
    const writeText = vi.fn<(text: string) => Promise<void>>().mockImplementationOnce(() => copyGate.promise);
    stubClipboard(writeText);

    state.projectsList = [{ id: PROJECT_1, name: '\u202EProject\u200B Alpha\u0007' }];
    state.projectsById.set(PROJECT_1, { id: PROJECT_1, name: '\u202EProject\u200B Alpha\u0007' });
    state.dealsById.set(DEAL_1, { id: DEAL_1, title: '\u202EDeal\u200B One', partyName: 'Acme\u0000\u2800 Corp' });
    state.dealsByParty.set(PARTY_1, [{ id: DEAL_1, title: '\u202EDeal\u200B One', partyName: 'Acme\u0000\u2800 Corp' }]);
    state.linksByMeeting.set(MEETING_1, [
      makeLink({ id: LINK_1, meetingId: MEETING_1, kind: 'party', targetId: PARTY_1, label: '\u202EAcme\u200B\u0007 Corp' }),
      makeLink({ id: LINK_2, meetingId: MEETING_1, kind: 'deal', targetId: DEAL_1, label: null }),
      makeLink({
        id: LINK_3,
        meetingId: MEETING_1,
        kind: 'future_kind' as MeetingLink['kind'],
        targetId: PARTY_2,
        label: '\u200B\u202E\u3164',
      }),
    ]);

    const { container } = await mountNode(<MeetingLinks meetingId={MEETING_1} isRecorder />);
    await waitUntil(
      () =>
        container.querySelectorAll('[data-testid="meeting-link"]').length === 3 &&
        container.textContent.includes('Deal One (Acme Corp)') &&
        container.querySelector('[data-testid="link-party-search"]') !== null,
      'sanitized links and resolved deal name rendered',
    );

    // Display text, ARIA labels, and unknown link kind fallback are clean and never crash.
    const rows = container.querySelectorAll('[data-testid="meeting-link"]');
    expect(rows[0]?.textContent).toContain('Acme Corp');
    expect(rows[0]?.textContent).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    const removeAria0 = rows[0]?.querySelector('button')?.getAttribute('aria-label') ?? '';
    expect(removeAria0).toContain('Acme Corp');
    expect(removeAria0).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    expect(rows[1]?.textContent).toContain('Deal One (Acme Corp)');
    expect(rows[2]?.textContent).toContain(`${en.meetings.links.unnamed}: ${en.meetings.links.unnamed}`);

    // Copy button prevents synchronous double-invocation, disables while in flight, and strips unsafe chars.
    const copyBtn = container.querySelector('[data-testid="meeting-links-copy"]')!;
    expect(copyBtn.className).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(copyBtn);
      clickNode(copyBtn);
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(copyBtn.disabled).toBe(true);
    const copied = writeText.mock.calls[0]?.[0] ?? '';
    expect(copied).toContain('Acme Corp');
    expect(copied).toContain('Deal One (Acme Corp)');
    for (const line of copied.split('\n')) {
      expect(line).not.toMatch(/[\p{Cc}\p{Cf}\u2800\u3164]/u);
    }

    await act(async () => {
      copyGate.resolve();
      await flushMicrotasks();
    });
    expect(copyBtn.disabled).toBe(false);

    // Invisible-only search string does not invoke crm.parties.search.
    vi.useFakeTimers();
    const searchInput = container.querySelector('[data-testid="link-party-search"]')!;
    await act(async () => {
      typeInput(searchInput, '\u200B\u200B');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(350);
      await flushMicrotasks();
    });
    expect(state.partySearch).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="link-party-loading"]')).toBeNull();
    expect(container.querySelector('[data-testid="link-party-empty"]')).toBeNull();

    // Over-long search query with unsafe chars is sanitized and capped at 100 code points, and linked toast name is sanitized.
    state.partySearch.mockResolvedValueOnce([{ id: PARTY_2, name: '\u202EMinh\u200B Anh\u0007' }]);
    const rawLong = `\u202E${'a'.repeat(PARTY_SEARCH_MAX_CHARS + 25)}\u200B`;
    await act(async () => {
      typeInput(searchInput, rawLong);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(350);
      await flushMicrotasks();
    });
    expect(state.partySearch).toHaveBeenCalledTimes(1);
    expect(state.partySearch).toHaveBeenCalledWith({ q: 'a'.repeat(PARTY_SEARCH_MAX_CHARS), limit: 5 });

    const hitRow = container.querySelector('[data-testid="link-party-hit"]')!;
    expect(hitRow.textContent).toContain('Minh Anh');
    expect(hitRow.textContent).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    await act(async () => {
      clickNode(hitRow.querySelector('button')!);
      await flushMicrotasks();
    });
    const statusText = container.querySelector('[data-testid="meeting-links-status"]')?.textContent ?? '';
    expect(statusText).toContain('Minh Anh');
    expect(statusText).not.toMatch(/[\p{Cc}\p{Cf}]/u);
  });
});
