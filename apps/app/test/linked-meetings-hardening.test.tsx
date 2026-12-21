// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for LinkedMeetings and ProjectMeetingsCard (#11276):
// - Target/org switch state resets and child remount keying (MeetingAskCustomer / MeetingProjectStatus)
// - Synchronous useRef submit lock + onMutate org/target snapshot fencing against late completions
// - Scoped query invalidations (byTarget, list, suggest, and crm.deals.timeline only for kind === 'deal')
// - selectedMeetingId reconciliation when availableToLink changes
// - Crash-proof formatSafeDate handling for malformed timestamps and RangeError throws
// - Module/slug/ID gating with zero RPCs and zero /undefined/meetings/... links
// - Unique useId() DOM IDs across multi-instance mounts, aria-controls/aria-expanded, loading status, 44 px targets, AI-off
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, useState, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MeetingOfTarget, ProjectMeeting } from '@ludy/kernel-contract';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { setCurrentOrg } from '../src/lib/http-fetch.ts';
import { setOrgModules } from '../src/lib/org-modules.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type AddLinkInput = { meetingId: string; kind: string; targetId: string };
type ListMeetingRow = {
  id: string;
  title: string;
  startedAt: string | null;
  recorderUserId: string;
};

const DEAL_1 = '01900000-0000-7000-8000-000000000001';
const DEAL_2 = '01900000-0000-7000-8000-000000000002';
const PARTY_1 = '01900000-0000-7000-8000-000000000011';
const PROJECT_1 = '01900000-0000-7000-8000-000000000021';
const PROJECT_2 = '01900000-0000-7000-8000-000000000022';
const MEETING_1 = '01900000-0000-7000-8000-000000000101';
const MEETING_2 = '01900000-0000-7000-8000-000000000102';
const MEETING_3 = '01900000-0000-7000-8000-000000000103';
const USER_1 = '01900000-0000-7000-8000-000000000901';
const USER_OTHER = '01900000-0000-7000-8000-000000000902';

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  modules: ['kernel', 'crm', 'meetings', 'projects'] as string[],
  params: { slug: 'org-a' } as Record<string, unknown> | undefined,
  orgGetCalls: 0,
  byTargetCalls: [] as Array<{ kind: string; targetId: string }>,
  listMeetingsCalls: 0,
  meGetCalls: 0,
  projectCardCalls: [] as Array<{ projectId: string }>,
  addLinkCalls: [] as AddLinkInput[],
  addLinkImpl: null as null | ((input: AddLinkInput) => Promise<unknown>),
  byTargetImpl: null as null | ((input: { kind: string; targetId: string }) => Promise<MeetingOfTarget[]>),
  listMeetingsImpl: null as null | (() => Promise<ListMeetingRow[]>),
  meGetImpl: null as null | (() => Promise<{ userId: string }>),
  projectCardImpl: null as null | ((input: { projectId: string }) => Promise<ProjectMeeting[]>),
  orgGetImpl: null as null | (() => Promise<{ orgId: string; slug: string; role: string }>),
  askCustomerMountSeq: 0,
  projectStatusMountSeq: 0,
  formatDateThrows: false,
}));

function operationKey(path: readonly string[], input?: unknown, type?: 'query'): unknown[] {
  return [
    [...path],
    {
      ...(input !== undefined ? { input } : {}),
      ...(type !== undefined ? { type } : {}),
    },
  ];
}

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.queryClient = new QC({
    defaultOptions: {
      queries: { retry: false, retryOnMount: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => operationKey(path, opts?.input);
        }
        if (prop === 'queryKey') {
          return (opts?: { input?: unknown }) => operationKey(path, opts?.input, 'query');
        }
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const queryKey = operationKey(path, opts?.input, 'query');
            const route = path.join('.');
            return {
              queryKey,
              queryFn: async () => {
                if (route === 'org.get') {
                  state.orgGetCalls += 1;
                  if (state.orgGetImpl) return state.orgGetImpl();
                  return { orgId: 'org-id-a', slug: String(state.params?.slug ?? 'org-a'), role: 'member' };
                }
                if (route === 'meetings.links.byTarget') {
                  const input = opts?.input as { kind: string; targetId: string };
                  state.byTargetCalls.push(input);
                  if (state.byTargetImpl) return state.byTargetImpl(input);
                  return [];
                }
                if (route === 'meetings.list') {
                  state.listMeetingsCalls += 1;
                  if (state.listMeetingsImpl) return state.listMeetingsImpl();
                  return [];
                }
                if (route === 'me.get') {
                  state.meGetCalls += 1;
                  if (state.meGetImpl) return state.meGetImpl();
                  return { userId: USER_1 };
                }
                if (route === 'meetings.links.projectCard') {
                  const input = opts?.input as { projectId: string };
                  state.projectCardCalls.push(input);
                  if (state.projectCardImpl) return state.projectCardImpl(input);
                  return [];
                }
                const existing = state.queryClient.getQueryData(queryKey);
                if (existing !== undefined) return existing;
                return Promise.reject(new Error(`Unexpected query ${route}`));
              },
            };
          };
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      meetings: {
        links: {
          add: async (input: AddLinkInput) => {
            state.addLinkCalls.push(input);
            if (state.addLinkImpl) return state.addLinkImpl(input);
            return { id: 'link-created', ...input };
          },
        },
      },
    },
    queryClient: state.queryClient,
    errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: state.modules }),
}));

vi.mock('../src/i18n/provider.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/i18n/provider.tsx')>();
  return {
    ...actual,
    useFormat: () => {
      const bound = actual.useFormat();
      return {
        ...bound,
        date: (value: string | null | undefined) => {
          if (state.formatDateThrows) {
            throw new RangeError('Invalid time value');
          }
          return bound.date(value);
        },
      };
    },
  };
});

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => state.params,
    Link: ({
      children,
      to,
      params,
      search,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      search?: Record<string, string>;
    } & Record<string, unknown>) => {
      const resolved = to
        .replace('$slug', params?.slug ?? 'undefined')
        .replace('$id', params?.id ?? 'undefined');
      const qs = search ? `?${new URLSearchParams(search).toString()}` : '';
      return createElement('a', { href: `${resolved}${qs}`, ...rest }, children);
    },
  };
});

vi.mock('../src/components/meeting-ask-customer.tsx', async () => {
  const { createElement } = await import('react');
  return {
    MeetingAskCustomer: ({ kind, targetId }: { kind: string; targetId: string }) => {
      const [instanceId] = useState(() => ++state.askCustomerMountSeq);
      return createElement('div', {
        'data-testid': 'meeting-ask-customer-probe',
        'data-instance': String(instanceId),
        'data-kind': kind,
        'data-target': targetId,
      });
    },
  };
});

vi.mock('../src/components/meeting-project-status.tsx', async () => {
  const { createElement } = await import('react');
  return {
    MeetingProjectStatus: ({ projectId, slug }: { projectId: string; slug: string }) => {
      const [instanceId] = useState(() => ++state.projectStatusMountSeq);
      return createElement('div', {
        'data-testid': 'meeting-project-status-probe',
        'data-instance': String(instanceId),
        'data-project': projectId,
        'data-slug': slug,
      });
    },
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { LinkedMeetings, formatSafeDate, resolveLinkedMeetingsSlug } = await import('../src/components/linked-meetings.tsx');
const { ProjectMeetingsCard } = await import('../src/components/project-meetings-card.tsx');

const domHarness = createScopedDomHarness();

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(ticks = 5) {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function wrap(node: ReactNode) {
  return (
    <StrictMode>
      <QueryClientProvider client={state.queryClient}>
        <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
          {node}
        </IntlProvider>
      </QueryClientProvider>
    </StrictMode>
  );
}

async function mount(node: ReactNode): Promise<{ container: FakeDomNode; root: Root }> {
  const body = domHarness.installScopedDom();
  (globalThis.document as unknown as Record<string, unknown>).oninput = null;
  (globalThis.document as unknown as Record<string, unknown>).onchange = null;
  const container = new FakeDomNode(1, 'div');
  body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  domHarness.setMountedRoot(root);
  await act(async () => {
    root.render(wrap(node));
    await flush();
  });
  return { container, root };
}

async function click(node: FakeDomNode | null | undefined) {
  if (!node) throw new Error('Expected DOM node to click');
  await act(async () => {
    node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    await flush(2);
  });
}

async function selectMeeting(selectNode: FakeDomNode | null | undefined, meetingId: string) {
  if (!selectNode) throw new Error('Expected select node');
  await act(async () => {
    for (const opt of selectNode.querySelectorAll('option')) {
      opt.selected = opt.value === meetingId;
    }
    selectNode.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    await flush(2);
  });
}

function makeLinkedRow(over: Partial<MeetingOfTarget> = {}): MeetingOfTarget {
  return {
    linkId: 'link-1',
    meetingId: MEETING_1,
    title: 'Họp báo giá quý 4',
    startedAt: '2026-11-10T03:00:00.000Z',
    status: 'ready',
    visibility: 'org',
    recorderUserId: USER_1,
    decisions: 2,
    openItems: 1,
    ...over,
  } as MeetingOfTarget;
}

function makeProjectRow(over: Partial<ProjectMeeting> = {}): ProjectMeeting {
  return {
    meetingId: MEETING_1,
    title: 'Họp khởi động dự án',
    startedAt: '2026-11-10T03:00:00.000Z',
    visibility: 'org',
    decisions: 2,
    openItems: 1,
    ...over,
  };
}

function seedDefaultOrg(orgId = 'org-id-a', slug = 'org-a', role = 'member') {
  state.queryClient.setQueryData(operationKey(['org', 'get'], undefined, 'query'), { orgId, slug, role });
}

function seedPickerData(meetings: ListMeetingRow[], userId = USER_1) {
  state.queryClient.setQueryData(operationKey(['me', 'get'], undefined, 'query'), { userId });
  state.queryClient.setQueryData(operationKey(['meetings', 'list'], { limit: 100 }, 'query'), meetings);
}

describe('LinkedMeetings & ProjectMeetingsCard hardening (#11276)', () => {
  beforeEach(() => {
    state.queryClient.clear();
    state.modules = ['kernel', 'crm', 'meetings', 'projects'];
    setOrgModules(null);
    state.params = { slug: 'org-a' };
    setCurrentOrg('org-a');
    state.orgGetCalls = 0;
    state.byTargetCalls = [];
    state.listMeetingsCalls = 0;
    state.meGetCalls = 0;
    state.projectCardCalls = [];
    state.addLinkCalls = [];
    state.addLinkImpl = null;
    state.byTargetImpl = null;
    state.listMeetingsImpl = null;
    state.meGetImpl = null;
    state.projectCardImpl = null;
    state.orgGetImpl = null;
    state.askCustomerMountSeq = 0;
    state.projectStatusMountSeq = 0;
    state.formatDateThrows = false;
  });

  afterEach(async () => {
    setOrgModules(null);
    setCurrentOrg(null);
    await domHarness.teardownScopedDom();
  });

  describe('pure helpers', () => {
    it('formatSafeDate formats valid timestamps and degrades gracefully on invalid values or RangeError', () => {
      const formatter = vi.fn((iso: string) => `FMT:${iso.slice(0, 10)}`);
      expect(formatSafeDate('2026-11-10T03:00:00.000Z', formatter)).toBe('FMT:2026-11-10');
      expect(formatSafeDate(' 2026-11-10 ', formatter)).toBe('FMT:2026-11-10');
      expect(formatter).toHaveBeenCalledTimes(2);

      formatter.mockClear();
      for (const bad of [null, undefined, '', '   ', 'not-a-date', '2026-99-99', '999999-01-01T00:00:00Z']) {
        expect(formatSafeDate(bad, formatter)).toBeNull();
      }
      expect(formatter).not.toHaveBeenCalled();

      expect(
        formatSafeDate('2026-11-10T03:00:00.000Z', () => {
          throw new RangeError('Invalid time value');
        }),
      ).toBeNull();
    });

    it('resolveLinkedMeetingsSlug trims valid slugs and rejects blank, sentinel, or path-breaking values', () => {
      expect(resolveLinkedMeetingsSlug('acme')).toBe('acme');
      expect(resolveLinkedMeetingsSlug('  acme-vn  ')).toBe('acme-vn');
      for (const bad of [undefined, null, 123, '', '   ', '.', '..', 'undefined', 'null', 'a/b', 'a?b', 'a#b', 'a\\b', 'a b', 'a\nb']) {
        expect(resolveLinkedMeetingsSlug(bad)).toBeNull();
      }
    });
  });

  describe('target and org isolation', () => {
    it('resets picker open state, selectedMeetingId, linkError, and remounts MeetingAskCustomer when switching targets or orgs', async () => {
      seedDefaultOrg('org-id-a', 'org-a', 'member');
      state.queryClient.setQueryData(operationKey(['meetings', 'links', 'byTarget'], { kind: 'deal', targetId: DEAL_1 }, 'query'), [
        makeLinkedRow({ linkId: 'l1', meetingId: MEETING_1 }),
      ]);
      state.queryClient.setQueryData(operationKey(['meetings', 'links', 'byTarget'], { kind: 'deal', targetId: DEAL_2 }, 'query'), [
        makeLinkedRow({ linkId: 'l2', meetingId: MEETING_1 }),
      ]);
      seedPickerData([
        { id: MEETING_2, title: 'Họp trao đổi thêm', startedAt: '2026-11-12T08:00:00.000Z', recorderUserId: USER_1 },
      ]);
      state.addLinkImpl = () => Promise.reject(new Error('Không thể gắn liên kết'));

      const { container, root } = await mount(<LinkedMeetings kind="deal" targetId={DEAL_1} />);
      const initialAskInstance = container.querySelector('[data-testid="meeting-ask-customer-probe"]')?.getAttribute('data-instance');
      expect(initialAskInstance).toBeTruthy();

      await click(container.querySelector('[data-testid="linked-meetings-toggle-picker"]'));
      await selectMeeting(container.querySelector('[data-testid="linked-meetings-select"]'), MEETING_2);
      await act(async () => {
        container.querySelector('[data-testid="linked-meetings-picker"]')?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
        await flush();
      });
      expect(container.textContent).toContain('Không thể gắn liên kết');
      expect(container.querySelector('[data-testid="linked-meetings-picker"]')).not.toBeNull();

      // Switch to Deal 2 in the same org: picker closes, error clears, and MeetingAskCustomer remounts.
      await act(async () => {
        root.render(wrap(<LinkedMeetings kind="deal" targetId={DEAL_2} />));
        await flush();
      });
      expect(container.querySelector('[data-testid="linked-meetings-picker"]')).toBeNull();
      expect(container.textContent).not.toContain('Không thể gắn liên kết');
      const deal2AskInstance = container.querySelector('[data-testid="meeting-ask-customer-probe"]')?.getAttribute('data-instance');
      expect(deal2AskInstance).not.toBe(initialAskInstance);

      // Reopen on Deal 2 and verify selection started empty.
      await click(container.querySelector('[data-testid="linked-meetings-toggle-picker"]'));
      expect(container.querySelector('[data-testid="linked-meetings-select"]')?.value).toBe('');
      await selectMeeting(container.querySelector('[data-testid="linked-meetings-select"]'), MEETING_2);

      // Switch to Org B: picker closes, selection clears, and MeetingAskCustomer remounts.
      state.params = { slug: 'org-b' };
      setCurrentOrg('org-b');
      seedDefaultOrg('org-id-b', 'org-b', 'member');
      await act(async () => {
        root.render(wrap(<LinkedMeetings kind="deal" targetId={DEAL_2} />));
        await flush();
      });
      expect(container.querySelector('[data-testid="linked-meetings-picker"]')).toBeNull();
      const orgBAskInstance = container.querySelector('[data-testid="meeting-ask-customer-probe"]')?.getAttribute('data-instance');
      expect(orgBAskInstance).not.toBe(deal2AskInstance);
    });

    it('ignores late addLink success after an org switch and does not invalidate the new org cache', async () => {
      const pending = deferred<unknown>();
      state.addLinkImpl = () => pending.promise;

      seedDefaultOrg('org-id-a', 'org-a', 'member');
      state.queryClient.setQueryData(operationKey(['meetings', 'links', 'byTarget'], { kind: 'deal', targetId: DEAL_1 }, 'query'), []);
      seedPickerData([{ id: MEETING_2, title: 'Họp Org A', startedAt: '2026-11-12T08:00:00.000Z', recorderUserId: USER_1 }]);

      const { container, root } = await mount(<LinkedMeetings kind="deal" targetId={DEAL_1} />);
      await click(container.querySelector('[data-testid="linked-meetings-toggle-picker"]'));
      await selectMeeting(container.querySelector('[data-testid="linked-meetings-select"]'), MEETING_2);
      await act(async () => {
        container.querySelector('[data-testid="linked-meetings-picker"]')?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
        await flush(2);
      });
      expect(state.addLinkCalls).toHaveLength(1);

      // Switch to Org B and seed Org B caches that share keys.
      state.params = { slug: 'org-b' };
      setCurrentOrg('org-b');
      seedDefaultOrg('org-id-b', 'org-b', 'member');
      const orgBTargetKey = operationKey(['meetings', 'links', 'byTarget'], { kind: 'deal', targetId: DEAL_1 }, 'query');
      const orgBMeetingKey = operationKey(['meetings', 'links', 'list'], { meetingId: MEETING_2 }, 'query');
      const orgBTimelineKey = operationKey(['crm', 'deals', 'timeline'], { dealId: DEAL_1, filter: 'all', limit: 25 }, 'query');
      state.queryClient.setQueryData(orgBTargetKey, []);
      state.queryClient.setQueryData(orgBMeetingKey, []);
      state.queryClient.setQueryData(orgBTimelineKey, { items: [], nextCursor: null });

      await act(async () => {
        root.render(wrap(<LinkedMeetings kind="deal" targetId={DEAL_1} />));
        await flush();
      });

      // Open picker on Org B so we verify late Org A success does not close Org B's picker.
      await click(container.querySelector('[data-testid="linked-meetings-toggle-picker"]'));
      expect(container.querySelector('[data-testid="linked-meetings-picker"]')).not.toBeNull();

      // Resolve Org A's late mutation.
      await act(async () => {
        pending.resolve({ id: 'late-link' });
        await flush();
      });

      expect(container.querySelector('[data-testid="linked-meetings-picker"]')).not.toBeNull();
      expect(state.queryClient.getQueryState(orgBTargetKey)?.isInvalidated).toBe(false);
      expect(state.queryClient.getQueryState(orgBMeetingKey)?.isInvalidated).toBe(false);
      expect(state.queryClient.getQueryState(orgBTimelineKey)?.isInvalidated).toBe(false);
    });

    it('ignores late addLink error after switching to another target in the same org', async () => {
      const pending = deferred<unknown>();
      state.addLinkImpl = () => pending.promise;

      seedDefaultOrg('org-id-a', 'org-a', 'member');
      state.queryClient.setQueryData(operationKey(['meetings', 'links', 'byTarget'], { kind: 'deal', targetId: DEAL_1 }, 'query'), []);
      state.queryClient.setQueryData(operationKey(['meetings', 'links', 'byTarget'], { kind: 'deal', targetId: DEAL_2 }, 'query'), []);
      seedPickerData([{ id: MEETING_2, title: 'Họp Deal 1', startedAt: '2026-11-12T08:00:00.000Z', recorderUserId: USER_1 }]);

      const { container, root } = await mount(<LinkedMeetings kind="deal" targetId={DEAL_1} />);
      await click(container.querySelector('[data-testid="linked-meetings-toggle-picker"]'));
      await selectMeeting(container.querySelector('[data-testid="linked-meetings-select"]'), MEETING_2);
      await act(async () => {
        container.querySelector('[data-testid="linked-meetings-picker"]')?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
        await flush(2);
      });

      // Switch to Deal 2 and open Deal 2's picker before Deal 1's request fails.
      await act(async () => {
        root.render(wrap(<LinkedMeetings kind="deal" targetId={DEAL_2} />));
        await flush();
      });
      await click(container.querySelector('[data-testid="linked-meetings-toggle-picker"]'));

      await act(async () => {
        pending.reject(new Error('Lỗi cũ từ Deal 1'));
        await flush();
      });

      expect(container.querySelector('[data-testid="linked-meetings-picker"]')).not.toBeNull();
      expect(container.textContent).not.toContain('Lỗi cũ từ Deal 1');
    });

    it('keys MeetingProjectStatus by org + project scope on ProjectMeetingsCard', async () => {
      seedDefaultOrg('org-id-a', 'org-a', 'member');
      state.queryClient.setQueryData(operationKey(['meetings', 'links', 'projectCard'], { projectId: PROJECT_1 }, 'query'), [makeProjectRow()]);
      state.queryClient.setQueryData(operationKey(['meetings', 'links', 'projectCard'], { projectId: PROJECT_2 }, 'query'), [makeProjectRow()]);

      const { container, root } = await mount(<ProjectMeetingsCard projectId={PROJECT_1} />);
      const firstId = container.querySelector('[data-testid="meeting-project-status-probe"]')?.getAttribute('data-instance');
      expect(firstId).toBeTruthy();

      await act(async () => {
        root.render(wrap(<ProjectMeetingsCard projectId={PROJECT_2} />));
        await flush();
      });
      const secondId = container.querySelector('[data-testid="meeting-project-status-probe"]')?.getAttribute('data-instance');
      expect(secondId).not.toBe(firstId);

      state.params = { slug: 'org-b' };
      setCurrentOrg('org-b');
      seedDefaultOrg('org-id-b', 'org-b', 'member');
      await act(async () => {
        root.render(wrap(<ProjectMeetingsCard projectId={PROJECT_2} />));
        await flush();
      });
      const thirdId = container.querySelector('[data-testid="meeting-project-status-probe"]')?.getAttribute('data-instance');
      expect(thirdId).not.toBe(secondId);
    });
  });

  describe('double-submit lock and scoped query invalidation', () => {
    it('blocks duplicate form submissions synchronously and invalidates only the mutated deal target, meeting, and deal timeline', async () => {
      const pending = deferred<unknown>();
      state.addLinkImpl = () => pending.promise;

      seedDefaultOrg('org-id-a', 'org-a', 'member');
      const deal1TargetKey = operationKey(['meetings', 'links', 'byTarget'], { kind: 'deal', targetId: DEAL_1 }, 'query');
      const deal2TargetKey = operationKey(['meetings', 'links', 'byTarget'], { kind: 'deal', targetId: DEAL_2 }, 'query');
      const m2ListKey = operationKey(['meetings', 'links', 'list'], { meetingId: MEETING_2 }, 'query');
      const m3ListKey = operationKey(['meetings', 'links', 'list'], { meetingId: MEETING_3 }, 'query');
      const m2SuggestKey = operationKey(['meetings', 'links', 'suggest'], { meetingId: MEETING_2 }, 'query');
      const m3SuggestKey = operationKey(['meetings', 'links', 'suggest'], { meetingId: MEETING_3 }, 'query');
      const deal1TimelineKey = operationKey(['crm', 'deals', 'timeline'], { dealId: DEAL_1, filter: 'all', limit: 25 }, 'query');
      const deal2TimelineKey = operationKey(['crm', 'deals', 'timeline'], { dealId: DEAL_2, filter: 'all', limit: 25 }, 'query');

      state.queryClient.setQueryData(deal1TargetKey, []);
      state.queryClient.setQueryData(deal2TargetKey, []);
      state.queryClient.setQueryData(m2ListKey, []);
      state.queryClient.setQueryData(m3ListKey, []);
      state.queryClient.setQueryData(m2SuggestKey, { tainted: true, ai: 'off', parties: [], deals: [] });
      state.queryClient.setQueryData(m3SuggestKey, { tainted: true, ai: 'off', parties: [], deals: [] });
      state.queryClient.setQueryData(deal1TimelineKey, { items: [], nextCursor: null });
      state.queryClient.setQueryData(deal2TimelineKey, { items: [], nextCursor: null });

      seedPickerData([
        { id: MEETING_2, title: 'Họp chốt đơn', startedAt: '2026-11-12T08:00:00.000Z', recorderUserId: USER_1 },
        { id: MEETING_3, title: 'Họp khác', startedAt: '2026-11-13T08:00:00.000Z', recorderUserId: USER_1 },
      ]);

      const { container } = await mount(<LinkedMeetings kind="deal" targetId={DEAL_1} />);
      await click(container.querySelector('[data-testid="linked-meetings-toggle-picker"]'));
      await selectMeeting(container.querySelector('[data-testid="linked-meetings-select"]'), MEETING_2);

      const form = container.querySelector('[data-testid="linked-meetings-picker"]');
      state.byTargetCalls = [];
      const invalidateSpy = vi.spyOn(state.queryClient, 'invalidateQueries');
      await act(async () => {
        form?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
        form?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
        await flush(2);
      });
      expect(state.addLinkCalls).toEqual([{ meetingId: MEETING_2, kind: 'deal', targetId: DEAL_1 }]);

      await act(async () => {
        pending.resolve({ id: 'link-new' });
        await flush();
      });

      const invalidatedKeys = invalidateSpy.mock.calls.map(([filters]) => filters?.queryKey);
      expect(invalidatedKeys).toEqual([
        operationKey(['meetings', 'links', 'byTarget'], { kind: 'deal', targetId: DEAL_1 }),
        operationKey(['meetings', 'links', 'list'], { meetingId: MEETING_2 }),
        operationKey(['meetings', 'links', 'suggest'], { meetingId: MEETING_2 }),
        operationKey(['crm', 'deals', 'timeline'], { dealId: DEAL_1 }),
      ]);
      invalidateSpy.mockRestore();

      expect(state.byTargetCalls).toEqual([{ kind: 'deal', targetId: DEAL_1 }]);
      expect(state.queryClient.getQueryState(deal2TargetKey)?.isInvalidated).toBe(false);
      expect(state.queryClient.getQueryState(m2ListKey)?.isInvalidated).toBe(true);
      expect(state.queryClient.getQueryState(m3ListKey)?.isInvalidated).toBe(false);
      expect(state.queryClient.getQueryState(m2SuggestKey)?.isInvalidated).toBe(true);
      expect(state.queryClient.getQueryState(m3SuggestKey)?.isInvalidated).toBe(false);
      expect(state.queryClient.getQueryState(deal1TimelineKey)?.isInvalidated).toBe(true);
      expect(state.queryClient.getQueryState(deal2TimelineKey)?.isInvalidated).toBe(false);
      expect(container.querySelector('[data-testid="linked-meetings-picker"]')).toBeNull();
    });

    it('does not invalidate crm.deals.timeline when linking a meeting to a party', async () => {
      seedDefaultOrg('org-id-a', 'org-a', 'member');
      const partyTargetKey = operationKey(['meetings', 'links', 'byTarget'], { kind: 'party', targetId: PARTY_1 }, 'query');
      const m2ListKey = operationKey(['meetings', 'links', 'list'], { meetingId: MEETING_2 }, 'query');
      const deal1TimelineKey = operationKey(['crm', 'deals', 'timeline'], { dealId: DEAL_1, filter: 'all', limit: 25 }, 'query');

      state.queryClient.setQueryData(partyTargetKey, []);
      state.queryClient.setQueryData(m2ListKey, []);
      state.queryClient.setQueryData(deal1TimelineKey, { items: [], nextCursor: null });
      seedPickerData([{ id: MEETING_2, title: 'Họp với khách hàng', startedAt: '2026-11-12T08:00:00.000Z', recorderUserId: USER_1 }]);

      const { container } = await mount(<LinkedMeetings kind="party" targetId={PARTY_1} />);
      await click(container.querySelector('[data-testid="linked-meetings-toggle-picker"]'));
      await selectMeeting(container.querySelector('[data-testid="linked-meetings-select"]'), MEETING_2);
      state.byTargetCalls = [];
      const invalidateSpy = vi.spyOn(state.queryClient, 'invalidateQueries');
      await act(async () => {
        container.querySelector('[data-testid="linked-meetings-picker"]')?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
        await flush();
      });

      const invalidatedKeys = invalidateSpy.mock.calls.map(([filters]) => filters?.queryKey);
      expect(invalidatedKeys).toEqual([
        operationKey(['meetings', 'links', 'byTarget'], { kind: 'party', targetId: PARTY_1 }),
        operationKey(['meetings', 'links', 'list'], { meetingId: MEETING_2 }),
        operationKey(['meetings', 'links', 'suggest'], { meetingId: MEETING_2 }),
      ]);
      invalidateSpy.mockRestore();

      expect(state.addLinkCalls).toEqual([{ meetingId: MEETING_2, kind: 'party', targetId: PARTY_1 }]);
      expect(state.byTargetCalls).toEqual([{ kind: 'party', targetId: PARTY_1 }]);
      expect(state.queryClient.getQueryState(m2ListKey)?.isInvalidated).toBe(true);
      expect(state.queryClient.getQueryState(deal1TimelineKey)?.isInvalidated).toBe(false);
    });
  });

  describe('selection reconciliation', () => {
    it('clears selectedMeetingId when the chosen meeting disappears from availableToLink', async () => {
      seedDefaultOrg('org-id-a', 'org-a', 'member');
      const targetKey = operationKey(['meetings', 'links', 'byTarget'], { kind: 'deal', targetId: DEAL_1 }, 'query');
      state.queryClient.setQueryData(targetKey, []);
      seedPickerData([
        { id: MEETING_2, title: 'Họp A', startedAt: '2026-11-12T08:00:00.000Z', recorderUserId: USER_1 },
        { id: MEETING_3, title: 'Họp B', startedAt: '2026-11-13T08:00:00.000Z', recorderUserId: USER_1 },
        { id: 'other-user-meeting', title: 'Họp người khác', startedAt: '2026-11-13T08:00:00.000Z', recorderUserId: USER_OTHER },
      ]);

      const { container } = await mount(<LinkedMeetings kind="deal" targetId={DEAL_1} />);
      await click(container.querySelector('[data-testid="linked-meetings-toggle-picker"]'));
      await selectMeeting(container.querySelector('[data-testid="linked-meetings-select"]'), MEETING_2);
      expect(container.querySelector('[data-testid="linked-meetings-add-btn"]')?.hasAttribute('disabled')).toBe(false);

      // MEETING_2 becomes linked via another tab/refetch, leaving only MEETING_3 available.
      await act(async () => {
        state.queryClient.setQueryData(targetKey, [makeLinkedRow({ linkId: 'l-ext', meetingId: MEETING_2, title: 'Họp A' })]);
        await flush();
      });

      expect(container.querySelector('[data-testid="linked-meetings-select"]')?.value).toBe('');
      expect(container.querySelector('[data-testid="linked-meetings-add-btn"]')?.hasAttribute('disabled')).toBe(true);
    });
  });

  describe('crash-proof date rendering', () => {
    it('renders LinkedMeetings list and picker options safely when startedAt is invalid or f.date throws', async () => {
      seedDefaultOrg('org-id-a', 'org-a', 'member');
      state.queryClient.setQueryData(operationKey(['meetings', 'links', 'byTarget'], { kind: 'deal', targetId: DEAL_1 }, 'query'), [
        makeLinkedRow({ linkId: 'l-bad', meetingId: MEETING_1, title: 'Họp ngày lỗi', startedAt: 'not-a-date' }),
        makeLinkedRow({ linkId: 'l-null', meetingId: MEETING_2, title: 'Họp chưa có ngày', startedAt: null }),
      ]);
      seedPickerData([
        { id: MEETING_3, title: 'Họp chọn ngày lỗi', startedAt: '2026-99-99', recorderUserId: USER_1 },
      ]);

      const { container } = await mount(<LinkedMeetings kind="deal" targetId={DEAL_1} />);
      expect(container.textContent).toContain('Họp ngày lỗi');
      expect(container.textContent).not.toContain('not-a-date');
      expect(container.textContent).toContain('Họp chưa có ngày');

      await click(container.querySelector('[data-testid="linked-meetings-toggle-picker"]'));
      const optionTexts = container.querySelectorAll('option').map((o) => o.textContent);
      expect(optionTexts).toContain('Họp chọn ngày lỗi');
      expect(optionTexts.join(' ')).not.toContain('2026-99-99');

      // Even if f.date throws RangeError on a valid ISO string, render degrades without throwing.
      state.formatDateThrows = true;
      await act(async () => {
        state.queryClient.setQueryData(operationKey(['meetings', 'links', 'byTarget'], { kind: 'deal', targetId: DEAL_1 }, 'query'), [
          makeLinkedRow({ linkId: 'l-throw', meetingId: MEETING_1, title: 'Họp formatter lỗi', startedAt: '2026-11-10T03:00:00.000Z' }),
        ]);
        await flush();
      });
      expect(container.textContent).toContain('Họp formatter lỗi');
    });

    it('renders ProjectMeetingsCard safely when startedAt is invalid or f.date throws', async () => {
      seedDefaultOrg('org-id-a', 'org-a', 'member');
      state.queryClient.setQueryData(operationKey(['meetings', 'links', 'projectCard'], { projectId: PROJECT_1 }, 'query'), [
        makeProjectRow({ meetingId: MEETING_1, title: 'Họp dự án ngày lỗi', startedAt: 'bad-timestamp' }),
        makeProjectRow({ meetingId: MEETING_2, title: 'Họp dự án hợp lệ', startedAt: '2026-11-10T03:00:00.000Z' }),
      ]);

      const { container } = await mount(<ProjectMeetingsCard projectId={PROJECT_1} />);
      expect(container.textContent).toContain('Họp dự án ngày lỗi');
      expect(container.textContent).not.toContain('bad-timestamp');
      expect(container.textContent).toContain('Họp dự án hợp lệ');

      state.formatDateThrows = true;
      await act(async () => {
        state.queryClient.setQueryData(operationKey(['meetings', 'links', 'projectCard'], { projectId: PROJECT_1 }, 'query'), [
          makeProjectRow({ meetingId: MEETING_2, title: 'Họp dự án chịu lỗi', startedAt: '2026-11-10T03:00:00.000Z' }),
        ]);
        await flush();
      });
      expect(container.textContent).toContain('Họp dự án chịu lỗi');
    });
  });

  describe('scope, module, and slug guards', () => {
    it('skips all RPCs and renders no broken /undefined/ links when slug is missing, targetId/projectId is blank, or meetings module is uninstalled', async () => {
      // 1. Missing slug
      state.params = {};
      const m1 = await mount(
        <>
          <LinkedMeetings kind="deal" targetId={DEAL_1} />
          <ProjectMeetingsCard projectId={PROJECT_1} />
        </>,
      );
      expect(m1.container.textContent).toBe('');
      expect(m1.container.querySelectorAll('a')).toHaveLength(0);
      expect(state.orgGetCalls).toBe(0);
      expect(state.byTargetCalls).toHaveLength(0);
      expect(state.listMeetingsCalls).toBe(0);
      expect(state.projectCardCalls).toHaveLength(0);
      await domHarness.teardownScopedDom();

      // 2. Literal "undefined" slug
      state.params = { slug: 'undefined' };
      const m2 = await mount(
        <>
          <LinkedMeetings kind="deal" targetId={DEAL_1} />
          <ProjectMeetingsCard projectId={PROJECT_1} />
        </>,
      );
      expect(m2.container.querySelectorAll('a')).toHaveLength(0);
      expect(state.orgGetCalls).toBe(0);
      await domHarness.teardownScopedDom();

      // 3. Blank whitespace targetId / projectId
      state.params = { slug: 'org-a' };
      const m3 = await mount(
        <>
          <LinkedMeetings kind="deal" targetId="   " />
          <ProjectMeetingsCard projectId="  " />
        </>,
      );
      expect(m3.container.textContent).toBe('');
      expect(state.orgGetCalls).toBe(0);
      expect(state.byTargetCalls).toHaveLength(0);
      expect(state.projectCardCalls).toHaveLength(0);
      await domHarness.teardownScopedDom();

      // 4. Meetings module uninstalled
      setOrgModules(['kernel', 'crm', 'projects']);
      const m4 = await mount(
        <>
          <LinkedMeetings kind="deal" targetId={DEAL_1} />
          <ProjectMeetingsCard projectId={PROJECT_1} />
        </>,
      );
      expect(m4.container.textContent).toBe('');
      expect(state.orgGetCalls).toBe(0);
      expect(state.byTargetCalls).toHaveLength(0);
      expect(state.projectCardCalls).toHaveLength(0);
    });
  });

  describe('accessibility, multi-instance IDs, loading state, touch targets, and AI-off compliance', () => {
    it('wires unique useId() DOM IDs and aria-controls/aria-expanded across two mounted LinkedMeetings instances for the same target', async () => {
      seedDefaultOrg('org-id-a', 'org-a', 'member');
      state.queryClient.setQueryData(operationKey(['meetings', 'links', 'byTarget'], { kind: 'deal', targetId: DEAL_1 }, 'query'), [
        makeLinkedRow(),
      ]);
      seedPickerData([{ id: MEETING_2, title: 'Họp tiếp theo', startedAt: '2026-11-12T08:00:00.000Z', recorderUserId: USER_1 }]);

      const { container } = await mount(
        <>
          <LinkedMeetings kind="deal" targetId={DEAL_1} />
          <LinkedMeetings kind="deal" targetId={DEAL_1} />
        </>,
      );

      const toggles = container.querySelectorAll('[data-testid="linked-meetings-toggle-picker"]');
      expect(toggles).toHaveLength(2);
      expect(toggles[0]?.getAttribute('aria-expanded')).toBe('false');
      expect(toggles[1]?.getAttribute('aria-expanded')).toBe('false');

      await click(toggles[0]);
      await click(toggles[1]);

      const forms = container.querySelectorAll('[data-testid="linked-meetings-picker"]');
      const selects = container.querySelectorAll('[data-testid="linked-meetings-select"]');
      const labels = container.querySelectorAll('label');
      expect(forms).toHaveLength(2);
      expect(selects).toHaveLength(2);
      expect(labels).toHaveLength(2);

      const formId1 = forms[0]?.getAttribute('id');
      const formId2 = forms[1]?.getAttribute('id');
      const selectId1 = selects[0]?.getAttribute('id');
      const selectId2 = selects[1]?.getAttribute('id');

      expect(formId1).toBeTruthy();
      expect(formId2).toBeTruthy();
      expect(formId1).not.toBe(formId2);
      expect(selectId1).toBeTruthy();
      expect(selectId2).toBeTruthy();
      expect(selectId1).not.toBe(selectId2);

      expect(toggles[0]?.getAttribute('aria-expanded')).toBe('true');
      expect(toggles[1]?.getAttribute('aria-expanded')).toBe('true');
      expect(toggles[0]?.getAttribute('aria-controls')).toBe(formId1);
      expect(toggles[1]?.getAttribute('aria-controls')).toBe(formId2);
      expect(labels[0]?.getAttribute('for')).toBe(selectId1);
      expect(labels[1]?.getAttribute('for')).toBe(selectId2);

      // 44 px phone touch targets on interactive controls and zero "Hỏi <name>" buttons.
      expect(toggles[0]?.className).toContain('max-md:min-h-11');
      expect(container.querySelector('[data-testid="linked-meetings-record-new"]')?.className).toContain('max-md:min-h-11');
      expect(container.querySelector('[data-testid="linked-meetings-add-btn"]')?.className).toContain('max-md:min-h-11');
      expect(container.querySelector('[data-testid="linked-meeting"]')?.querySelector('a')?.className).toContain('max-md:min-h-11');
      expect(container.textContent).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/);
    });

    it('renders an accessible aria-busy loading status while picker queries load', async () => {
      const pendingList = deferred<ListMeetingRow[]>();
      const pendingMe = deferred<{ userId: string }>();
      state.listMeetingsImpl = () => pendingList.promise;
      state.meGetImpl = () => pendingMe.promise;

      seedDefaultOrg('org-id-a', 'org-a', 'member');
      state.queryClient.setQueryData(operationKey(['meetings', 'links', 'byTarget'], { kind: 'deal', targetId: DEAL_1 }, 'query'), []);

      const { container } = await mount(<LinkedMeetings kind="deal" targetId={DEAL_1} />);
      await click(container.querySelector('[data-testid="linked-meetings-toggle-picker"]'));

      const form = container.querySelector('[data-testid="linked-meetings-picker"]');
      const loading = container.querySelector('[data-testid="linked-meetings-picker-loading"]');
      expect(form?.getAttribute('aria-busy')).toBe('true');
      expect(loading).not.toBeNull();
      expect(loading?.getAttribute('role')).toBe('status');
      expect(loading?.getAttribute('aria-live')).toBe('polite');
      expect(loading?.getAttribute('aria-busy')).toBe('true');
      expect(loading?.textContent).toBe(viMessages.common.loading);

      await act(async () => {
        pendingMe.resolve({ userId: USER_1 });
        pendingList.resolve([{ id: MEETING_2, title: 'Họp mới tải xong', startedAt: '2026-11-12T08:00:00.000Z', recorderUserId: USER_1 }]);
        await flush();
      });

      expect(container.querySelector('[data-testid="linked-meetings-picker-loading"]')).toBeNull();
      expect(container.querySelector('[data-testid="linked-meetings-select"]')).not.toBeNull();
      expect(container.textContent).toContain('Họp mới tải xong');
    });
  });
});
