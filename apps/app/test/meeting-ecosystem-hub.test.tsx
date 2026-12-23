// SPDX-License-Identifier: AGPL-3.0-only
// Mounted component tests for <MeetingEcosystemHub> (#12115):
// zero extra RPCs on initial mount, role/module gating, safe org-modules fallback,
// Draft Quote + Quick Deal flows, lazy ContractDrafterDialog launch, Project Tasks sync,
// CRM Care Activity prefill/save, WCAG AA touch targets & live status, and redaction key reset.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionItemView, MeetingLink, MeetingResults } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_ID = '00000000-0000-4000-8000-000000000010';
const MEETING_OCCURRED_AT = '2026-12-20T03:00:00.000Z';
const USER_ID = '00000000-0000-4000-8000-000000000099';
const RESULT_ID_PUB = '66666666-6666-4666-8666-666666666662';
const DEAL_ID = '11111111-1111-4111-8111-111111111111';
const CREATED_DEAL_ID = '11111111-1111-4111-8111-111111111199';
const QUOTE_ID = '99999999-9999-4999-8999-999999999999';
const PARTY_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_PARTY_ID = '22222222-2222-4222-8222-222222222299';
const POSITION_ID = '33333333-3333-4333-8333-333333333333';
const PROJECT_ID = '44444444-4444-4444-8444-444444444444';
const PROJECT_ID_2 = '44444444-4444-4444-8444-444444444499';
const TASK_ID_LINKED = '55555555-5555-4555-8555-555555555551';
const TASK_ID_UNLINKED = '55555555-5555-4555-8555-555555555552';
const TASK_ID_ACCEPTED_NEW = '55555555-5555-4555-8555-555555555553';
const TASK_ID_OTHER_PROJECT = '55555555-5555-4555-8555-555555555554';
const ITEM_ID_LINKED = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const ITEM_ID_ACCEPTED = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const ITEM_ID_PUBLISHED = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
const ITEM_ID_DRAFT_SUGGESTED = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4';
const ITEM_ID_NEEDS_ASSIGNEE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5';
const ITEM_ID_FLAGGED = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa6';
const ITEM_ID_NO_DATE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa7';
const ITEM_ID_OTHER_PROJECT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa8';
const ENVELOPE_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  modules: ['kernel', 'meetings', 'crm', 'sign', 'projects'] as string[],
  throwOnModules: false,
  queryFnsCalled: [] as Array<{ route: string; input: Record<string, unknown> }>,
  calls: [] as Array<{ route: string; input: Record<string, unknown> }>,
  invalidatedKeys: [] as unknown[],
  navigateCalls: [] as Array<Record<string, unknown>>,
  toasts: [] as Array<{ message: string; tone?: string | undefined }>,
  drafterProps: null as null | Record<string, unknown>,
  handlers: {
    'crm.quotes.save': null as null | ((input: Record<string, unknown>) => Promise<unknown>),
    'crm.deals.create': null as null | ((input: Record<string, unknown>) => Promise<unknown>),
    'crm.deals.get': null as null | ((input: Record<string, unknown>) => Promise<unknown>),
    'crm.parties.search': null as null | ((input: Record<string, unknown>) => Promise<unknown>),
    'crm.activities.create': null as null | ((input: Record<string, unknown>) => Promise<unknown>),
    'meetings.actionItems.accept': null as null | ((input: Record<string, unknown>) => Promise<unknown>),
    'meetings.links.add': null as null | ((input: Record<string, unknown>) => Promise<unknown>),
    'projects.taskProjects': null as null | ((input: Record<string, unknown>) => Promise<unknown>),
    'projects.addTask': null as null | ((input: Record<string, unknown>) => Promise<unknown>),
  },
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => {
    if (state.throwOnModules) {
      throw new Error('org-modules unavailable');
    }
    return state.modules;
  },
  subscribeOrgModules: () => () => undefined,
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, tone?: string) => {
    state.toasts.push({ message, tone });
  },
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const qc = new QC({ defaultOptions: { queries: { retryOnMount: false, retry: false }, mutations: { retry: false } } });
  const origInvalidate = qc.invalidateQueries.bind(qc);
  qc.invalidateQueries = ((filters?: { queryKey?: unknown }) => {
    if (filters?.queryKey !== undefined) state.invalidatedKeys.push(filters.queryKey);
    return origInvalidate(filters as Parameters<QueryClient['invalidateQueries']>[0]);
  }) as QueryClient['invalidateQueries'];
  state.client = qc;

  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            const input = opts?.input ?? {};
            return {
              queryKey: opts?.input !== undefined && Object.keys(opts.input).length > 0 ? [...path, opts.input] : path,
              queryFn: async () => {
                state.queryFnsCalled.push({ route, input });
                if (route === 'projects.taskProjects') {
                  if (state.handlers['projects.taskProjects']) return state.handlers['projects.taskProjects'](input);
                  return [
                    { taskId: TASK_ID_LINKED, project: { id: PROJECT_ID, name: 'Trien khai ERP' } },
                    { taskId: TASK_ID_OTHER_PROJECT, project: { id: PROJECT_ID_2, name: 'Du an Khac' } },
                  ];
                }
                if (route === 'crm.deals.get') {
                  if (state.handlers['crm.deals.get']) return state.handlers['crm.deals.get'](input);
                  return {
                    id: DEAL_ID,
                    partyId: PARTY_ID,
                    partyName: 'Cong ty Minh Anh',
                    title: 'Goi ERP Q1',
                    amount: '50000000',
                    currency: 'VND',
                  };
                }
                if (route === 'crm.parties.search') {
                  if (state.handlers['crm.parties.search']) return state.handlers['crm.parties.search'](input);
                  return [{ id: PARTY_ID, name: 'Cong ty TNHH Minh Anh', kind: 'organization', taxCode: '0312345678' }];
                }
                return [];
              },
            };
          };
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          return async (input?: Record<string, unknown>) => {
            const route = path.join('.');
            const payload = input ?? {};
            state.calls.push({ route, input: payload });
            const handler = state.handlers[route as keyof typeof state.handlers];
            if (handler) return handler(payload);
            if (route === 'crm.quotes.save') return { id: QUOTE_ID, dealId: payload.dealId };
            if (route === 'crm.deals.create') return { id: CREATED_DEAL_ID, partyId: payload.partyId, title: payload.title };
            if (route === 'meetings.links.add') {
              return {
                id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
                kind: payload.kind,
                targetId: payload.targetId,
                label: 'New Deal',
                createdAt: '2026-12-23T10:00:00.000Z',
              };
            }
            if (route === 'meetings.actionItems.accept') {
              return { itemId: payload.itemId, taskId: TASK_ID_ACCEPTED_NEW };
            }
            if (route === 'projects.addTask') return { projectId: payload.projectId, taskId: payload.taskId, added: true };
            if (route === 'crm.activities.create') return { id: '77777777-7777-4777-8777-777777777777' };
            return {};
          };
        }
        return node([...path, prop]);
      },
    });

  return {
    orpc: node([]),
    queryClient: qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react');
  return {
    useNavigate: () => (opts: Record<string, unknown>) => {
      state.navigateCalls.push(opts);
      return Promise.resolve();
    },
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
      const path = to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? '');
      const qs = search ? `?${new URLSearchParams(search).toString()}` : '';
      return createElement('a', { href: `${path}${qs}`, ...rest }, children);
    },
  };
});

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

vi.mock('../src/components/sign/contract-drafter-dialog.tsx', async () => {
  const { createElement } = await import('react');
  return {
    ContractDrafterDialog: (props: Record<string, unknown>) => {
      state.drafterProps = props;
      if (!props.open) return null;
      return createElement(
        'div',
        { 'data-testid': 'mock-contract-drafter-dialog' },
        createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'mock-drafter-create',
            onClick: () => (props.onEnvelopeCreated as ((id: string) => void) | undefined)?.(ENVELOPE_ID),
          },
          'Create draft envelope',
        ),
        createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'mock-drafter-close',
            onClick: () => (props.onOpenChange as ((open: boolean) => void) | undefined)?.(false),
          },
          'Close drafter',
        ),
      );
    },
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingEcosystemHub } = await import('../src/components/meeting-ecosystem-hub.tsx');
const { orpc } = await import('../src/lib/api.ts');

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setInputValue(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  fakeValueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode, nextValue: string): void {
  for (const opt of node.querySelectorAll('option')) {
    opt.selected = opt.value === nextValue;
  }
  fakeValueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function submitForm(form: FakeDomNode): void {
  form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

async function flushAsync(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

function makeItem(over: Partial<ActionItemView> = {}): ActionItemView {
  return {
    id: ITEM_ID_PUBLISHED,
    updatedAt: '2026-12-23T08:00:00.000Z',
    stage: 'published',
    status: 'suggested',
    title: 'Trien khai module bao gia',
    who: 'Lan',
    whoUserId: null,
    when: 'Thu sau',
    whenDate: '2026-12-25',
    transcriptSeconds: 50,
    flags: [],
    tainted: false,
    taskId: null,
    positions: [],
    clean: true,
    suggestion: null,
    ...over,
  };
}

function makeLink(over: Partial<MeetingLink>): MeetingLink {
  return {
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
    meetingId: MEETING_ID,
    kind: 'party',
    targetId: PARTY_ID,
    label: 'Cong ty Minh Anh',
    createdBy: USER_ID,
    createdAt: '2026-12-23T08:00:00.000Z',
    ...over,
  };
}

function seedCachedLinks(links: MeetingLink[]): void {
  const opts = orpc.meetings.links.list.queryOptions({ input: { meetingId: MEETING_ID } });
  state.client.setQueryData(opts.queryKey, links);
}

describe('<MeetingEcosystemHub /> mounted flows (#12115)', () => {
  const harness = createScopedDomHarness();
  let mountedRoots: Root[] = [];

  beforeEach(() => {
    harness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    mountedRoots = [];
    state.client.clear();
    state.modules = ['kernel', 'meetings', 'crm', 'sign', 'projects'];
    state.throwOnModules = false;
    state.queryFnsCalled = [];
    state.calls = [];
    state.invalidatedKeys = [];
    state.navigateCalls = [];
    state.toasts = [];
    state.drafterProps = null;
    for (const k of Object.keys(state.handlers) as Array<keyof typeof state.handlers>) {
      state.handlers[k] = null;
    }
  });

  afterEach(async () => {
    for (const root of mountedRoots.splice(0)) {
      act(() => root.unmount());
    }
    await harness.teardownScopedDom();
  });

  function renderHub(
    props: Partial<Parameters<typeof MeetingEcosystemHub>[0]> & { hubKey?: string } = {},
  ) {
    const { hubKey, ...rest } = props;
    const container = globalThis.document.createElement('div') as unknown as FakeDomNode;
    globalThis.document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as HTMLElement);
    mountedRoots.push(root);

    const mount = (override: Partial<Parameters<typeof MeetingEcosystemHub>[0]> & { hubKey?: string } = {}) => {
      const { hubKey: nextKey, ...nextRest } = override;
      const defaultResults: MeetingResults = {
        meetingId: MEETING_ID,
        isRecorder: true,
        draft: null,
        published: {
          id: RESULT_ID_PUB,
          feature: 'meetings.summary',
          stage: 'published',
          summary: 'Khách hàng đề nghị gửi báo giá, ký NDA và theo dõi triển khai dự án.',
          decisions: ['Chốt phạm vi giai đoạn 1'],
          tainted: false,
          updatedAt: '2026-12-23T09:00:00.000Z',
        },
        items: [
          makeItem({
            id: ITEM_ID_LINKED,
            stage: 'published',
            status: 'accepted',
            taskId: TASK_ID_LINKED,
            title: 'Viec da dong bo san',
          }),
          makeItem({
            id: ITEM_ID_ACCEPTED,
            stage: 'draft',
            status: 'accepted',
            taskId: TASK_ID_UNLINKED,
            title: 'Viec da nhan chua gan du an',
          }),
          makeItem({
            id: ITEM_ID_PUBLISHED,
            stage: 'published',
            status: 'suggested',
            taskId: null,
            positions: [{ id: POSITION_ID, title: 'Quan ly du an' }],
            title: 'Tao  bao cao khoi dong',
            whenDate: '2026-12-25',
          }),
          makeItem({
            id: ITEM_ID_NEEDS_ASSIGNEE,
            stage: 'published',
            status: 'suggested',
            taskId: null,
            positions: [],
            clean: false,
            title: 'Viec chua ro nguoi phu trach',
          }),
          makeItem({
            id: ITEM_ID_FLAGGED,
            stage: 'published',
            status: 'suggested',
            taskId: null,
            positions: [{ id: POSITION_ID, title: 'Quan ly du an' }],
            flags: ['contact_in_title'],
            clean: false,
            title: 'Goi 0901234567 chot don',
            whenDate: '2026-12-25',
          }),
          makeItem({
            id: ITEM_ID_NO_DATE,
            stage: 'published',
            status: 'suggested',
            taskId: null,
            positions: [{ id: POSITION_ID, title: 'Quan ly du an' }],
            flags: [],
            clean: false,
            title: 'Gui tai lieu huong dan',
            whenDate: null,
          }),
          makeItem({
            id: ITEM_ID_OTHER_PROJECT,
            stage: 'published',
            status: 'accepted',
            taskId: TASK_ID_OTHER_PROJECT,
            title: 'Viec dang nam o du an khac',
          }),
          makeItem({
            id: ITEM_ID_DRAFT_SUGGESTED,
            stage: 'draft',
            status: 'suggested',
            taskId: null,
            title: 'Viec nhap chua duyet khong duoc dong bo',
          }),
        ],
        transcriptDraft: 0,
        transcriptUnread: 0,
        transcriptUnreadKey: '',
      };
      const merged = {
        slug: 'acme',
        meetingId: MEETING_ID,
        meetingTitle: 'Chốt báo giá và ký NDA dự án ERP',
        meetingOccurredAt: MEETING_OCCURRED_AT,
        isRecorder: true,
        orgRole: 'member',
        orgName: 'Acme VN',
        results: defaultResults,
        ...rest,
        ...nextRest,
      };
      act(() => {
        root.render(
          <QueryClientProvider client={state.client}>
            <IntlProvider locale="en" messages={catalog('en')}>
              <MeetingEcosystemHub key={nextKey ?? hubKey ?? 'ecosystem-hub-1'} {...merged} />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
    };

    mount();
    return { container, rerender: mount };
  }

  it('triggers ZERO extra RPCs on initial render and renders all 4 cards with WCAG AA touch targets', async () => {
    seedCachedLinks([
      makeLink({ id: 'l1', kind: 'deal', targetId: DEAL_ID, label: 'Goi ERP Q1' }),
      makeLink({ id: 'l2', kind: 'party', targetId: PARTY_ID, label: 'Cong ty Minh Anh' }),
      makeLink({ id: 'l3', kind: 'project', targetId: PROJECT_ID, label: 'Trien khai ERP' }),
    ]);

    const { container } = renderHub();
    await flushAsync();

    // Critical requirement: zero extra network queries on initial render.
    expect(state.queryFnsCalled).toEqual([]);
    expect(state.calls).toEqual([]);

    expect(container.querySelector('[data-testid="meeting-ecosystem-hub"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="ecosystem-card-quote"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="ecosystem-card-contract"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="ecosystem-card-project-tasks"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="ecosystem-card-crm-care"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="ecosystem-hub-live-status"]')?.getAttribute('aria-live')).toBe('polite');

    // Action buttons enforce >=44px mobile touch target class.
    const quoteBtn = container.querySelector('[data-testid="ecosystem-quote-create-btn"]');
    expect(quoteBtn?.className).toContain('max-md:min-h-11');
  });

  it('hides completely for viewer role, respects module gating, and survives throwing installedModules()', async () => {
    seedCachedLinks([
      makeLink({ id: 'l1', kind: 'deal', targetId: DEAL_ID, label: 'Deal A' }),
      makeLink({ id: 'l2', kind: 'project', targetId: PROJECT_ID, label: 'Proj A' }),
    ]);

    const viewerRender = renderHub({ orgRole: 'viewer' });
    await flushAsync();
    expect(viewerRender.container.querySelector('[data-testid="meeting-ecosystem-hub"]')).toBeNull();
    expect(state.queryFnsCalled).toEqual([]);

    state.modules = ['kernel', 'meetings', 'sign'];
    const signOnly = renderHub({ orgRole: 'member' });
    await flushAsync();
    expect(signOnly.container.querySelector('[data-testid="ecosystem-card-contract"]')).not.toBeNull();
    expect(signOnly.container.querySelector('[data-testid="ecosystem-card-quote"]')).toBeNull();
    expect(signOnly.container.querySelector('[data-testid="ecosystem-card-project-tasks"]')).toBeNull();
    expect(signOnly.container.querySelector('[data-testid="ecosystem-card-crm-care"]')).toBeNull();

    state.throwOnModules = true;
    const throwingRender = renderHub({ orgRole: 'owner' });
    await flushAsync();
    expect(throwingRender.container.querySelector('[data-testid="meeting-ecosystem-hub"]')).toBeNull();
  });

  it('creates a Draft Quote with empty notes by default (never leaking internal text) and supports explicit opt-in from published summary', async () => {
    seedCachedLinks([makeLink({ id: 'l1', kind: 'deal', targetId: DEAL_ID, label: 'Goi ERP Q1' })]);
    const { container } = renderHub();

    const createBtn = container.querySelector('[data-testid="ecosystem-quote-create-btn"]')!;
    act(() => clickNode(createBtn));
    await flushAsync();

    expect(state.calls).toHaveLength(1);
    expect(state.calls[0]?.route).toBe('crm.quotes.save');
    // Notes are omitted by default so internal remarks are never printed on customer quotes unexpectedly.
    expect(state.calls[0]?.input).toEqual({
      dealId: DEAL_ID,
      lines: [],
    });
    expect(state.navigateCalls).toContainEqual({
      to: '/$slug/deals',
      params: { slug: 'acme' },
      search: { deal: DEAL_ID, quote: QUOTE_ID },
    });
    expect(container.querySelector('[data-testid="ecosystem-hub-live-status"]')?.textContent).not.toBe('');

    // Explicit opt-in populates the editable textarea from published summary only, then saves the reviewed notes.
    state.calls = [];
    const fillBtn = container.querySelector('[data-testid="ecosystem-quote-fill-notes"]')!;
    act(() => clickNode(fillBtn));
    await flushAsync();
    const notesField = container.querySelector('[data-testid="ecosystem-quote-notes"]')!;
    expect(notesField.value).toContain('Khách hàng đề nghị gửi báo giá');
    act(() => clickNode(createBtn));
    await flushAsync();
    expect(state.calls[0]?.input.notes).toContain('Khách hàng đề nghị gửi báo giá');
  });

  it('supports Quick Deal + Draft Quote with Vietnamese amount formatting, skips links.add for non-recorder, and recovers on partial quote failure', async () => {
    seedCachedLinks([makeLink({ id: 'l1', kind: 'party', targetId: PARTY_ID, label: 'Cong ty Minh Anh' })]);
    const { container } = renderHub({ isRecorder: true });

    act(() => clickNode(container.querySelector('[data-testid="ecosystem-quick-deal-toggle"]')!));
    await flushAsync();

    const titleInput = container.querySelector('[data-testid="ecosystem-quick-deal-title"]')!;
    const amountInput = container.querySelector('[data-testid="ecosystem-quick-deal-amount"]')!;
    const form = container.querySelector('[data-testid="ecosystem-quick-deal-form"]')!;

    // Invalid decimal amount is blocked before calling the API.
    act(() => setInputValue(amountInput, 'not-a-number'));
    act(() => submitForm(form));
    await flushAsync();
    expect(state.calls).toEqual([]);

    // Valid Vietnamese grouped decimal amount ("25.000.000,50") creates deal -> links to meeting -> creates draft quote.
    act(() => {
      setInputValue(titleInput, 'Goi trien khai 2026');
      setInputValue(amountInput, '25.000.000,50');
    });
    act(() => submitForm(form));
    await flushAsync();

    expect(state.calls.map((c) => c.route)).toEqual(['crm.deals.create', 'meetings.links.add', 'crm.quotes.save']);
    expect(state.calls[0]?.input).toEqual({
      partyId: PARTY_ID,
      title: 'Goi trien khai 2026',
      amount: '25000000.50',
      expectedClose: null,
    });
    expect(state.calls[1]?.input).toEqual({
      meetingId: MEETING_ID,
      kind: 'deal',
      targetId: CREATED_DEAL_ID,
    });
    expect(state.navigateCalls).toContainEqual({
      to: '/$slug/deals',
      params: { slug: 'acme' },
      search: { deal: CREATED_DEAL_ID, quote: QUOTE_ID },
    });

    // Non-recorder skips meetings.links.add, and quote failure closes quick-deal form & offers Retry Quote (preventing duplicate deals).
    state.calls = [];
    state.navigateCalls = [];
    seedCachedLinks([makeLink({ id: 'l1', kind: 'party', targetId: PARTY_ID, label: 'Cong ty Minh Anh' })]);
    state.handlers['crm.quotes.save'] = async () => {
      throw new Error('quote service busy');
    };
    const nonRec = renderHub({ isRecorder: false });
    act(() => clickNode(nonRec.container.querySelector('[data-testid="ecosystem-quick-deal-toggle"]')!));
    await flushAsync();
    act(() => submitForm(nonRec.container.querySelector('[data-testid="ecosystem-quick-deal-form"]')!));
    await flushAsync();

    expect(state.calls.map((c) => c.route)).toEqual(['crm.deals.create', 'crm.quotes.save']);
    expect(nonRec.container.querySelector('[data-testid="ecosystem-quick-deal-form"]')).toBeNull();
    expect(nonRec.container.querySelector('[data-testid="ecosystem-quick-deal-toggle"]')).toBeNull();
    const fallbackLink = nonRec.container.querySelector('[data-testid="ecosystem-quote-open-created-deal"]');
    expect(fallbackLink).not.toBeNull();
    expect(fallbackLink?.getAttribute('href')).toContain(CREATED_DEAL_ID);

    // Retrying quote calls crm.quotes.save on the existing CREATED_DEAL_ID without creating a second deal.
    state.calls = [];
    state.handlers['crm.quotes.save'] = null;
    act(() => clickNode(nonRec.container.querySelector('[data-testid="ecosystem-quote-retry-created-deal"]')!));
    await flushAsync();
    expect(state.calls.map((c) => c.route)).toEqual(['crm.quotes.save']);
    expect(state.calls[0]?.input).toMatchObject({ dealId: CREATED_DEAL_ID, lines: [] });

    // When meetings.links.add fails during Quick Deal, surface the link-failed notice instead of claiming full link success.
    state.calls = [];
    state.toasts = [];
    seedCachedLinks([makeLink({ id: 'l1', kind: 'party', targetId: PARTY_ID, label: 'Cong ty Minh Anh' })]);
    state.handlers['meetings.links.add'] = async () => {
      throw new Error('link failed');
    };
    const linkFailHub = renderHub({ isRecorder: true });
    act(() => clickNode(linkFailHub.container.querySelector('[data-testid="ecosystem-quick-deal-toggle"]')!));
    await flushAsync();
    act(() => submitForm(linkFailHub.container.querySelector('[data-testid="ecosystem-quick-deal-form"]')!));
    await flushAsync();
    expect(state.toasts[0]?.tone).toBe('error');
    expect(state.toasts[0]?.message).toContain('could not be linked');
  });

  it('launches ContractDrafterDialog lazily with pre-matched NDA template, enriches ALL linked contacts via useQueries, and navigates on draft envelope creation', async () => {
    seedCachedLinks([
      makeLink({ id: 'l1', kind: 'party', targetId: PARTY_ID, label: 'Cong ty Minh Anh' }),
      makeLink({ id: 'l2', kind: 'party', targetId: OTHER_PARTY_ID, label: 'Cong ty Binh Minh' }),
    ]);
    state.handlers['crm.parties.search'] = async (input) => {
      if (String(input.q).includes('Minh Anh')) {
        return [{ id: PARTY_ID, name: 'Cong ty TNHH Minh Anh', kind: 'organization', taxCode: '0312345678' }];
      }
      if (String(input.q).includes('Binh Minh')) {
        return [{ id: OTHER_PARTY_ID, name: 'Cong ty CP Binh Minh', kind: 'organization', taxCode: '0398765432' }];
      }
      return [];
    };
    const { container } = renderHub({ meetingTitle: 'Thỏa thuận bảo mật NDA đối tác' });
    await flushAsync();

    // No party search before clicking open.
    expect(state.queryFnsCalled).toEqual([]);
    expect(container.querySelector('[data-testid="ecosystem-contract-kind"]')?.value).toBe('nda_mutual');

    act(() => clickNode(container.querySelector('[data-testid="ecosystem-contract-open-btn"]')!));
    await flushAsync();

    const searchQueries = state.queryFnsCalled.filter((q) => q.route === 'crm.parties.search');
    expect(searchQueries).toHaveLength(2);
    expect(container.querySelector('[data-testid="mock-contract-drafter-dialog"]')).not.toBeNull();
    expect(state.drafterProps?.initialKind).toBe('nda_mutual');
    expect(state.drafterProps?.defaultPartyAName).toBe('Acme VN');
    expect(state.drafterProps?.hasWriterRole).toBe(true);
    expect(state.drafterProps?.crmContacts).toEqual([
      { id: PARTY_ID, name: 'Cong ty TNHH Minh Anh', kind: 'organization', taxCode: '0312345678' },
      { id: OTHER_PARTY_ID, name: 'Cong ty CP Binh Minh', kind: 'organization', taxCode: '0398765432' },
    ]);

    act(() => clickNode(container.querySelector('[data-testid="mock-drafter-create"]')!));
    await flushAsync();

    expect(state.invalidatedKeys).toContainEqual(['sign', 'envelopes']);
    expect(state.navigateCalls).toContainEqual({
      to: '/$slug/sign/envelopes/$id',
      params: { slug: 'acme', id: ENVELOPE_ID },
    });
  });

  it('lazily checks linked project tasks, enforces item.clean/flags/date safeguards, flags tasks in other projects, and resets state on project relink', async () => {
    seedCachedLinks([makeLink({ id: 'l1', kind: 'project', targetId: PROJECT_ID, label: 'Trien khai ERP' })]);
    const onOpenActionItems = vi.fn();
    const { container } = renderHub({ onOpenActionItems });
    await flushAsync();

    expect(state.queryFnsCalled).toEqual([]);

    act(() => clickNode(container.querySelector('[data-testid="ecosystem-project-tasks-toggle"]')!));
    await flushAsync();

    // Lazily queried taskProjects once expanded.
    expect(state.queryFnsCalled).toHaveLength(1);
    expect(state.queryFnsCalled[0]?.route).toBe('projects.taskProjects');
    expect(state.queryFnsCalled[0]?.input).toEqual({
      taskIds: [TASK_ID_LINKED, TASK_ID_UNLINKED, TASK_ID_OTHER_PROJECT],
    });

    // Unpublished draft suggested item is NOT listed.
    expect(container.querySelector(`[data-testid="ecosystem-project-task-row-${ITEM_ID_DRAFT_SUGGESTED}"]`)).toBeNull();
    // Already-linked task shows synced badge.
    expect(container.querySelector(`[data-testid="ecosystem-project-task-synced-${ITEM_ID_LINKED}"]`)).not.toBeNull();
    // Task already in another project shows other-project badge instead of an attach button (avoiding 409).
    const otherProjBadge = container.querySelector(`[data-testid="ecosystem-project-task-other-project-${ITEM_ID_OTHER_PROJECT}"]`);
    expect(otherProjBadge?.textContent).toContain('Du an Khac');
    expect(container.querySelector(`[data-testid="ecosystem-project-task-action-${ITEM_ID_OTHER_PROJECT}"]`)).toBeNull();

    // Clean item shows assignee & seat title on the row before clicking accept.
    const assigneeEl = container.querySelector(`[data-testid="ecosystem-project-task-assignee-${ITEM_ID_PUBLISHED}"]`);
    expect(assigneeEl?.textContent).toContain('Lan (Quan ly du an)');

    // Flagged item (contact_in_title) and item without parsed due date MUST NOT offer 1-click accept; both route to Summary.
    expect(container.querySelector(`[data-testid="ecosystem-project-task-action-${ITEM_ID_FLAGGED}"]`)).toBeNull();
    expect(container.querySelector(`[data-testid="ecosystem-project-task-confirm-${ITEM_ID_FLAGGED}"]`)).not.toBeNull();
    expect(container.querySelector(`[data-testid="ecosystem-project-task-action-${ITEM_ID_NO_DATE}"]`)).toBeNull();
    expect(container.querySelector(`[data-testid="ecosystem-project-task-confirm-${ITEM_ID_NO_DATE}"]`)).not.toBeNull();

    // Attach accepted item with existing taskId.
    act(() => clickNode(container.querySelector(`[data-testid="ecosystem-project-task-action-${ITEM_ID_ACCEPTED}"]`)!));
    await flushAsync();

    const addCall = state.calls.find((c) => c.route === 'projects.addTask');
    expect(addCall?.input).toMatchObject({
      projectId: PROJECT_ID,
      taskId: TASK_ID_UNLINKED,
    });
    expect(String(addCall?.input.idempotencyKey)).toMatch(/^[0-9a-f-]{36}$/i);
    expect(container.querySelector(`[data-testid="ecosystem-project-task-synced-${ITEM_ID_ACCEPTED}"]`)).not.toBeNull();

    // Accept single-seat published item via meetings.actionItems.accept then attach via projects.addTask (never orphan projects.createTask).
    state.calls = [];
    act(() => clickNode(container.querySelector(`[data-testid="ecosystem-project-task-action-${ITEM_ID_PUBLISHED}"]`)!));
    await flushAsync();

    expect(state.calls.map((c) => c.route)).toEqual(['meetings.actionItems.accept', 'projects.addTask']);
    // Must submit item.title.trim() verbatim (preserving double space) so server AI taint & basedOn checks match.
    expect(state.calls[0]?.input).toEqual({
      itemId: ITEM_ID_PUBLISHED,
      confirmed: true,
      title: 'Tao  bao cao khoi dong',
      due: '2026-12-25',
      positionId: POSITION_ID,
      basedOn: '2026-12-23T08:00:00.000Z',
    });
    expect(state.calls[1]?.input).toMatchObject({
      projectId: PROJECT_ID,
      taskId: TASK_ID_ACCEPTED_NEW,
    });
    expect(container.querySelector(`[data-testid="ecosystem-project-task-synced-${ITEM_ID_PUBLISHED}"]`)).not.toBeNull();

    // Unpositioned item directs the user to Summary tab instead of creating an orphan task.
    const confirmBtn = container.querySelector(`[data-testid="ecosystem-project-task-confirm-${ITEM_ID_NEEDS_ASSIGNEE}"]`)!;
    expect(confirmBtn).not.toBeNull();
    act(() => clickNode(confirmBtn));
    expect(onOpenActionItems).toHaveBeenCalledTimes(1);

    // Relinking the meeting to a second project resets sync state and uses a distinct idempotencyKey for Project B.
    const firstKeyForAccepted = String(addCall?.input.idempotencyKey);
    state.calls = [];
    act(() => {
      seedCachedLinks([makeLink({ id: 'l2', kind: 'project', targetId: PROJECT_ID_2, label: 'Du an B' })]);
    });
    await flushAsync();
    const reattachBtn = container.querySelector(`[data-testid="ecosystem-project-task-action-${ITEM_ID_ACCEPTED}"]`)!;
    expect(reattachBtn).not.toBeNull();
    act(() => clickNode(reattachBtn));
    await flushAsync();
    const secondAddCall = state.calls.find((c) => c.route === 'projects.addTask');
    expect(secondAddCall?.input).toMatchObject({ projectId: PROJECT_ID_2, taskId: TASK_ID_UNLINKED });
    expect(String(secondAddCall?.input.idempotencyKey)).not.toBe(firstKeyForAccepted);
  });

  it('resolves deal customer even when a different party is linked, omits dealId on mismatch, and resets state on redaction key remount', async () => {
    // Meeting has a linked deal (whose customer is PARTY_ID) AND a DIFFERENT linked contact (OTHER_PARTY_ID).
    seedCachedLinks([
      makeLink({ id: 'l1', kind: 'party', targetId: OTHER_PARTY_ID, label: 'Doi tac khac' }),
      makeLink({ id: 'l2', kind: 'deal', targetId: DEAL_ID, label: 'Goi ERP Q1' }),
    ]);
    const { container, rerender } = renderHub({ hubKey: 'ecosystem-hub-m1-0' });
    await flushAsync();

    expect(state.queryFnsCalled).toEqual([]);

    act(() => clickNode(container.querySelector('[data-testid="ecosystem-crm-care-toggle"]')!));
    await flushAsync();

    // Must lazily fetch crm.deals.get even though OTHER_PARTY_ID was already linked.
    expect(state.queryFnsCalled.some((q) => q.route === 'crm.deals.get')).toBe(true);
    const partySelect = container.querySelector('[data-testid="ecosystem-crm-care-party"]')!;
    expect(partySelect).not.toBeNull();
    // Defaults to the linked deal's customer (PARTY_ID).
    expect(partySelect.value).toBe(PARTY_ID);

    // Switching to OTHER_PARTY_ID must show the mismatch hint and OMIT dealId to avoid 422 ACTIVITY_DEAL_PARTY_MISMATCH.
    act(() => setSelectValue(partySelect, OTHER_PARTY_ID));
    await flushAsync();
    expect(container.querySelector('[data-testid="ecosystem-crm-care-deal-omitted-hint"]')).not.toBeNull();

    act(() => submitForm(container.querySelector('[data-testid="ecosystem-crm-care-form"]')!));
    await flushAsync();

    const mismatchCall = state.calls.find((c) => c.route === 'crm.activities.create');
    expect(mismatchCall?.input).toMatchObject({
      partyId: OTHER_PARTY_ID,
      kind: 'meeting',
      occurredAt: MEETING_OCCURRED_AT,
      title: 'Chốt báo giá và ký NDA dự án ERP',
      nextStepText: 'Viec da dong bo san',
      nextStepDueOn: '2026-12-25',
    });
    expect(mismatchCall?.input.dealId).toBeUndefined();
    expect(container.querySelector('[data-testid="ecosystem-crm-care-saved-badge"]')).not.toBeNull();

    // Re-opening and selecting the deal's own customer (PARTY_ID) attaches dealId cleanly.
    state.calls = [];
    act(() => clickNode(container.querySelector('[data-testid="ecosystem-crm-care-toggle"]')!));
    await flushAsync();
    act(() => setSelectValue(container.querySelector('[data-testid="ecosystem-crm-care-party"]')!, PARTY_ID));
    await flushAsync();
    act(() => submitForm(container.querySelector('[data-testid="ecosystem-crm-care-form"]')!));
    await flushAsync();

    const matchedCall = state.calls.find((c) => c.route === 'crm.activities.create');
    expect(matchedCall?.input).toMatchObject({
      partyId: PARTY_ID,
      dealId: DEAL_ID,
      kind: 'meeting',
      occurredAt: MEETING_OCCURRED_AT,
    });

    // Remounting with a new key (simulating redactedEpoch increment in MeetingDetailPage) clears saved & expanded state.
    rerender({ hubKey: 'ecosystem-hub-m1-1' });
    await flushAsync();
    expect(container.querySelector('[data-testid="ecosystem-crm-care-saved-badge"]')).toBeNull();
    expect(container.querySelector('[data-testid="ecosystem-crm-care-form"]')).toBeNull();
  });

  it('does not get stuck when ticking create-task then clearing next-step, and surfaces failed crm.deals.get with retry', async () => {
    seedCachedLinks([makeLink({ id: 'l1', kind: 'party', targetId: PARTY_ID, label: 'Cong ty Minh Anh' })]);
    const { container } = renderHub();

    act(() => clickNode(container.querySelector('[data-testid="ecosystem-crm-care-toggle"]')!));
    await flushAsync();

    // Tick "create follow-up task", then clear next step, then submit: must NOT fail or lock the user out.
    const createTaskCb = container.querySelector('[data-testid="ecosystem-crm-care-create-task"]')!;
    const nextStepInput = container.querySelector('[data-testid="ecosystem-crm-care-next-step"]')!;
    act(() => clickNode(createTaskCb));
    await flushAsync();
    act(() => setInputValue(nextStepInput, ''));
    await flushAsync();
    act(() => submitForm(container.querySelector('[data-testid="ecosystem-crm-care-form"]')!));
    await flushAsync();

    const saved = state.calls.find((c) => c.route === 'crm.activities.create');
    expect(saved?.input).toMatchObject({ partyId: PARTY_ID, kind: 'meeting' });
    expect(saved?.input.createNextStepTask).toBeUndefined();
    expect(saved?.input.nextStepText).toBeUndefined();

    // Failed crm.deals.get on deal-only link shows error & retry button; retry recovers and enables save.
    state.calls = [];
    state.client.clear();
    seedCachedLinks([makeLink({ id: 'l2', kind: 'deal', targetId: DEAL_ID, label: 'Deleted deal' })]);
    let shouldFailDeal = true;
    state.handlers['crm.deals.get'] = async () => {
      if (shouldFailDeal) throw new Error('deal not found');
      return { id: DEAL_ID, partyId: PARTY_ID, partyName: 'Cong ty Minh Anh', title: 'Deal', amount: '0', currency: 'VND' };
    };
    const dealFailHub = renderHub();
    act(() => clickNode(dealFailHub.container.querySelector('[data-testid="ecosystem-crm-care-toggle"]')!));
    await flushAsync();

    expect(dealFailHub.container.querySelector('[data-testid="ecosystem-crm-care-deal-error"]')).not.toBeNull();
    const retryBtn = dealFailHub.container.querySelector('[data-testid="ecosystem-crm-care-deal-retry"]')!;
    expect(retryBtn).not.toBeNull();

    shouldFailDeal = false;
    act(() => clickNode(retryBtn));
    await flushAsync();
    expect(dealFailHub.container.querySelector('[data-testid="ecosystem-crm-care-deal-error"]')).toBeNull();

    // Failed crm.deals.get when a contact IS also linked shows contact-only notice and saves without dealId.
    state.calls = [];
    state.client.clear();
    shouldFailDeal = true;
    seedCachedLinks([
      makeLink({ id: 'l3', kind: 'party', targetId: OTHER_PARTY_ID, label: 'Doi tac khac' }),
      makeLink({ id: 'l4', kind: 'deal', targetId: DEAL_ID, label: 'Deleted deal' }),
    ]);
    const dealAndPartyFailHub = renderHub();
    act(() => clickNode(dealAndPartyFailHub.container.querySelector('[data-testid="ecosystem-crm-care-toggle"]')!));
    await flushAsync();
    expect(dealAndPartyFailHub.container.querySelector('[data-testid="ecosystem-crm-care-deal-error"]')?.textContent).toContain('contact only');
    act(() => submitForm(dealAndPartyFailHub.container.querySelector('[data-testid="ecosystem-crm-care-form"]')!));
    await flushAsync();
    const fallbackSave = state.calls.find((c) => c.route === 'crm.activities.create');
    expect(fallbackSave?.input.partyId).toBe(OTHER_PARTY_ID);
    expect(fallbackSave?.input.dealId).toBeUndefined();
  });
});
