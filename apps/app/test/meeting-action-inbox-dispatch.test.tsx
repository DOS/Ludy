// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM tests for Initiative 4J-2 (#12887):
// - Viewer fail-closed & taskHidden === true fail-closed guards
// - 1-click Complete / Reopen with optimistic update + Undo (`tasks.setStatus`)
// - Inline Due Date / Assignee Quick Edit popover (`tasks.update`)
// - 1-click Push to Projects (batched `projects.taskProjects` badge, unaccepted accept->addTask flow, module gate)
// - 1-click Push to CRM Follow-Up dialog (`crm.parties.search`, `crm.activities.create`, createNextStepTask default, module gate)
// - MeetingOpenActions urgency pills, assignee & meeting filters, single batched taskProjects call (zero N+1),
//   100% functional with AI off, and 44px mobile touch targets (`max-md:min-h-11`).
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  vietnamToday,
  type OpenActionItemRow,
  type OpenActionItemsInput,
  type OpenActionItemsResponse,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { addIsoCalendarDays } from '../src/lib/meeting-action-inbox.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const USER_LAN = '11111111-1111-4111-8111-111111111111';
const USER_NAM = '22222222-2222-4222-8222-222222222222';
const SEAT_LAN = '33333333-3333-4333-8333-333333333331';
const SEAT_NAM = '33333333-3333-4333-8333-333333333332';
const MEETING_1 = '00000000-0000-4000-8000-0000000000c1';
const MEETING_2 = '00000000-0000-4000-8000-0000000000c2';
const ITEM_1 = '00000000-0000-4000-8000-000000000101';
const ITEM_2 = '00000000-0000-4000-8000-000000000102';
const ITEM_3 = '00000000-0000-4000-8000-000000000103';
const ITEM_4 = '00000000-0000-4000-8000-000000000104';
const TASK_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const TASK_2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const TASK_ACCEPTED = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa9';
const PROJECT_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const PROJECT_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const PARTY_1 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
const PARTY_2 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2';
const DEAL_1 = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';

const MEMBERS = [
  { userId: USER_LAN, displayName: 'Chị Lan', email: 'lan@example.com', role: 'member' },
  { userId: USER_NAM, displayName: 'Anh Nam', email: 'nam@example.com', role: 'member' },
] as const;

const mockState = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  orgRole: 'member' as 'owner' | 'admin' | 'member' | 'viewer',
  modules: ['kernel', 'meetings', 'projects', 'crm'] as string[],
  openCalls: [] as OpenActionItemsInput[],
  openHandler: null as null | ((input: OpenActionItemsInput) => OpenActionItemsResponse),
  openResponse: null as OpenActionItemsResponse | null,
  taskProjectsResponse: [] as Array<{ taskId: string; project: { id: string; name: string } }>,
  taskProjectsCalls: [] as Array<{ taskIds: string[] }>,
  projectsListResponse: {
    projects: [
      { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1', name: 'Triển khai Q4', status: 'active' },
      { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2', name: 'Hợp đồng Hoa Sen', status: 'on_hold' },
    ],
    canWrite: true,
    truncated: false,
  },
  partySearchResults: [
    { id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2', name: 'Công ty Á Châu', kind: 'organization', taxCode: '0109999999' },
  ],
  setStatusCalls: [] as Array<Record<string, unknown>>,
  setStatusShouldFail: false,
  taskUpdateCalls: [] as Array<Record<string, unknown>>,
  acceptCalls: [] as Array<Record<string, unknown>>,
  addTaskCalls: [] as Array<Record<string, unknown>>,
  addTaskHandler: null as null | ((input: Record<string, unknown>) => Promise<unknown>),
  dealGetHandler: null as null | (() => Promise<{ dealId: string; partyId: string; partyName: string }>),
  crmCreateCalls: [] as Array<Record<string, unknown>>,
  partySearchCalls: [] as Array<{ q: string; limit?: number }>,
  toasts: [] as Array<{ msg: string; kind: string }>,
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (msg: string, kind = 'info') => {
    mockState.toasts.push({ msg, kind });
  },
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => [...mockState.modules],
  useModulesVersion: () => 0,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: [...mockState.modules], aiEnabled: false }),
}));

vi.mock('@ludy/ui/components/checkbox', async () => {
  const { createElement } = await import('react');
  return {
    Checkbox: ({
      checked,
      disabled,
      onCheckedChange,
      ...rest
    }: Record<string, unknown> & {
      checked?: boolean;
      disabled?: boolean;
      onCheckedChange?: (next: boolean) => void;
    }) =>
      createElement('button', {
        type: 'button',
        role: 'checkbox',
        'aria-checked': String(Boolean(checked)),
        disabled: Boolean(disabled),
        onClick: () => {
          if (!disabled) onCheckedChange?.(!checked);
        },
        ...rest,
      }),
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createContext, createElement, useContext } = await import('react');
  const OpenCtx = createContext(false);
  return {
    Dialog: ({ open, children }: { open?: boolean; onOpenChange?: (next: boolean) => void; children?: ReactNode }) =>
      createElement(OpenCtx.Provider, { value: Boolean(open) }, createElement('div', null, children)),
    DialogTrigger: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
    DialogContent: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => {
      const open = useContext(OpenCtx);
      return open ? createElement('div', { role: 'dialog', ...rest }, children) : null;
    },
    DialogHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => createElement('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) => createElement('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogClose: ({ render, children }: { render?: ReactElement; children?: ReactNode }) =>
      render ?? createElement('button', { type: 'button' }, children),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  mockState.client = new QC({
    defaultOptions: { queries: { retryOnMount: false, retry: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => ({
            queryKey: opts?.input && Object.keys(opts.input).length > 0 ? [...path, opts.input] : path,
            queryFn: async () => {
              const route = path.join('.');
              if (route === 'org.get') return { role: mockState.orgRole, members: [...MEMBERS] };
              if (route === 'me.get') return { userId: USER_LAN };
              if (route === 'ai.meter') {
                return { aiOn: false, state: 'none', percent: null, scope: null, resetAt: '2026-12-31T00:00:00.000Z' };
              }
              if (route === 'meetings.actionItems.openList') {
                const input = (opts?.input ?? {}) as OpenActionItemsInput;
                mockState.openCalls.push(input);
                if (mockState.openHandler) return mockState.openHandler(input);
                return (
                  mockState.openResponse ?? {
                    rows: [],
                    hasMore: false,
                    totalOpen: 0,
                    overdueCount: 0,
                    partyOptions: [],
                    dealOptions: [],
                    projectOptions: [],
                  }
                );
              }
              if (route === 'projects.taskProjects') {
                const input = (opts?.input ?? { taskIds: [] }) as { taskIds: string[] };
                mockState.taskProjectsCalls.push(input);
                return mockState.taskProjectsResponse;
              }
              if (route === 'projects.list') {
                return mockState.projectsListResponse;
              }
              if (route === 'chart.get') {
                return {
                  root: [],
                  positions: [
                    { id: SEAT_LAN, title: 'Kế toán trưởng', status: 'active', holder: null },
                    { id: SEAT_NAM, title: 'Trưởng nhóm Kinh doanh', status: 'active', holder: null },
                  ],
                };
              }
              if (route === 'crm.deals.get') {
                if (mockState.dealGetHandler) return mockState.dealGetHandler();
                return { dealId: DEAL_1, partyId: PARTY_1, partyName: 'Công ty Hoa Sen' };
              }
              if (route === 'crm.parties.search') {
                const input = (opts?.input ?? { q: '' }) as { q: string; limit?: number };
                mockState.partySearchCalls.push(input);
                return mockState.partySearchResults;
              }
              if (route === 'meetings.openFocus.status') return { enabled: false, reason: 'off', estimate: null };
              if (route === 'meetings.ask.status') return { enabled: false, reason: 'off', estimate: null };
              if (route === 'meetings.assignee.status') return { enabled: false };
              return {};
            },
          });
        }
        if (prop === 'call') {
          return async (input: Record<string, unknown>) => {
            const route = path.join('.');
            if (route === 'tasks.setStatus') {
              mockState.setStatusCalls.push(input);
              if (mockState.setStatusShouldFail) throw new Error('TASK_SET_STATUS_FAILED');
              return { taskId: String(input.id), status: String(input.status) };
            }
            if (route === 'tasks.update') {
              mockState.taskUpdateCalls.push(input);
              return { taskId: String(input.id), revision: 2 };
            }
            if (route === 'meetings.actionItems.accept') {
              mockState.acceptCalls.push(input);
              return { itemId: String(input.itemId), taskId: TASK_ACCEPTED };
            }
            if (route === 'projects.addTask') {
              mockState.addTaskCalls.push(input);
              if (mockState.addTaskHandler) return mockState.addTaskHandler(input);
              return { projectId: String(input.projectId), taskId: String(input.taskId), added: true };
            }
            if (route === 'crm.activities.create') {
              mockState.crmCreateCalls.push(input);
              return { id: 'ffffffff-ffff-4fff-8fff-fffffffffff1' };
            }
            return {};
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: mockState.client,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => `d:${v.slice(0, 10)}`,
    dateTime: (v: string) => `dt:${v.slice(0, 16)}`,
    time: (v: string) => `t:${v.slice(11, 16)}`,
    number: (v: number | bigint | string) => String(v),
    aiAmount: (v: string) => `$${v}`,
  }),
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react');
  return {
    Link: ({
      children,
      to,
      params,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
    } & Record<string, unknown>) =>
      createElement(
        'a',
        { href: to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? ''), ...rest },
        children,
      ),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingActionInboxDispatch } = await import('../src/components/meeting-action-inbox-dispatch.tsx');
const { MeetingOpenActions } = await import('../src/components/meeting-open-actions.tsx');

const TODAY = vietnamToday();
const YESTERDAY = addIsoCalendarDays(TODAY, -1);
const IN_3_DAYS = addIsoCalendarDays(TODAY, 3);
const IN_12_DAYS = addIsoCalendarDays(TODAY, 12);

function makeRow(over: Partial<OpenActionItemRow> = {}): OpenActionItemRow {
  return {
    id: ITEM_1,
    meetingId: MEETING_1,
    meetingTitle: 'Họp giao ban tuần',
    heldAt: '2026-12-15T02:00:00.000Z',
    title: 'Gửi báo giá gói kế toán',
    who: 'Nam',
    whoUserId: USER_NAM,
    assigneeSeat: 'Trưởng nhóm Kinh doanh',
    when: TODAY,
    whenDate: TODAY,
    overdue: false,
    assigned: true,
    taskStatus: 'in_progress',
    taskId: TASK_1,
    taskHidden: false,
    flags: [],
    clean: false,
    links: [],
    isRecorder: true,
    ...over,
  };
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function submitForm(form: FakeDomNode): void {
  form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode, nextValue: string): void {
  for (const opt of node.querySelectorAll('option')) {
    opt.selected = opt.value === nextValue;
  }
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function typeInput(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') {
    node.type = 'text';
  }
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
}

describe('MeetingActionInboxDispatch fail-closed, complete/undo, quick-edit, Projects & CRM flows (#12887)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    mockState.client.clear();
    mockState.orgRole = 'member';
    mockState.modules = ['kernel', 'meetings', 'projects', 'crm'];
    mockState.openCalls = [];
    mockState.openHandler = null;
    mockState.taskProjectsResponse = [];
    mockState.taskProjectsCalls = [];
    mockState.setStatusCalls = [];
    mockState.setStatusShouldFail = false;
    mockState.taskUpdateCalls = [];
    mockState.acceptCalls = [];
    mockState.addTaskCalls = [];
    mockState.addTaskHandler = null;
    mockState.dealGetHandler = null;
    mockState.crmCreateCalls = [];
    mockState.partySearchCalls = [];
    mockState.toasts = [];
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('fails closed for viewer role and for taskHidden === true', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.client}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <MeetingActionInboxDispatch
              slug="org-a"
              row={makeRow()}
              canWrite={false}
              projectsInstalled
              crmInstalled
              linkedProject={null}
            />
            <MeetingActionInboxDispatch
              slug="org-a"
              row={makeRow({ id: ITEM_2, taskHidden: true, taskId: null })}
              canWrite
              projectsInstalled
              crmInstalled
              linkedProject={null}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    await flushMicrotasks();

    expect(container.querySelector('[data-testid="inbox-dispatch-bar"]')).toBeNull();
    expect(container.querySelector('[data-testid="inbox-complete-toggle"]')).toBeNull();
    expect(container.querySelector('[data-testid="inbox-push-project-toggle"]')).toBeNull();
    expect(container.querySelector('[data-testid="inbox-push-crm-toggle"]')).toBeNull();
  });

  it('completes a task with 1 click, shows Reopen + inline Undo, and reverts status on Undo', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const offers: Array<{ taskId: string; previousStatus: string }> = [];

    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.client}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <MeetingActionInboxDispatch
              slug="org-a"
              row={makeRow({ taskStatus: 'in_progress' })}
              canWrite
              projectsInstalled={false}
              crmInstalled={false}
              linkedProject={null}
              onCompletedUndoOffer={(o) => offers.push({ taskId: o.taskId, previousStatus: o.previousStatus })}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    await flushMicrotasks();

    const completeBtn = container.querySelector('[data-testid="inbox-complete-toggle"]');
    expect(completeBtn?.textContent).toBe('Hoàn thành');
    expect(completeBtn?.className).toContain('max-md:min-h-11');

    await act(async () => {
      if (completeBtn) clickNode(completeBtn);
    });
    await flushMicrotasks();

    expect(mockState.setStatusCalls).toHaveLength(1);
    expect(mockState.setStatusCalls[0]).toMatchObject({ id: TASK_1, status: 'done' });
    expect(container.querySelector('[data-testid="inbox-complete-toggle"]')?.textContent).toBe('Mở lại');
    expect(container.querySelector('[data-testid="inbox-completed-badge"]')?.textContent).toBe('Đã hoàn thành');
    expect(offers).toEqual([{ taskId: TASK_1, previousStatus: 'in_progress' }]);

    const undoBtn = container.querySelector('[data-testid="inbox-complete-undo"]');
    expect(undoBtn?.textContent).toBe('Hoàn tác');
    await act(async () => {
      if (undoBtn) clickNode(undoBtn);
    });
    await flushMicrotasks();

    expect(mockState.setStatusCalls).toHaveLength(2);
    expect(mockState.setStatusCalls[1]).toMatchObject({ id: TASK_1, status: 'in_progress' });
    expect(container.querySelector('[data-testid="inbox-complete-toggle"]')?.textContent).toBe('Hoàn thành');
  });

  it('edits due date and assignee seat inline via popover and calls tasks.update', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.client}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <MeetingActionInboxDispatch
              slug="org-a"
              row={makeRow({ whenDate: '2026-12-15' })}
              canWrite
              projectsInstalled={false}
              crmInstalled={false}
              linkedProject={null}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    await flushMicrotasks();

    const editToggle = container.querySelector('[data-testid="inbox-quick-edit-toggle"]');
    await act(async () => {
      if (editToggle) clickNode(editToggle);
    });
    await flushMicrotasks();

    const popover = container.querySelector('[data-testid="inbox-quick-edit-popover"]');
    expect(popover).not.toBeNull();
    const dueInput = popover?.querySelector('[data-testid="inbox-quick-edit-due"]');
    const seatSelect = popover?.querySelector('[data-testid="inbox-quick-edit-seat"]');
    expect(dueInput).not.toBeNull();
    expect(seatSelect).not.toBeNull();

    await act(async () => {
      if (dueInput) typeInput(dueInput, '20/12/2026');
      if (seatSelect) setSelectValue(seatSelect, SEAT_LAN);
    });
    await flushMicrotasks();

    const form = popover?.querySelector('form');
    await act(async () => {
      if (form) submitForm(form);
    });
    await flushMicrotasks();

    expect(mockState.taskUpdateCalls).toHaveLength(1);
    expect(mockState.taskUpdateCalls[0]).toMatchObject({
      id: TASK_1,
      due: '2026-12-20T16:59:00.000Z',
      assigneePositionId: SEAT_LAN,
    });
    expect(container.querySelector('[data-testid="inbox-quick-edit-popover"]')).toBeNull();
  });

  it('pushes an unaccepted item to Projects by accepting first then calling projects.addTask, and renders linked badge', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const unassignedRow = makeRow({
      id: ITEM_2,
      assigned: false,
      taskId: null,
      taskStatus: null,
      title: 'Chuẩn bị kế hoạch bàn giao',
      whenDate: '2026-12-22',
      positions: [{ id: SEAT_NAM, title: 'Trưởng nhóm Kinh doanh' }],
      links: [{ kind: 'project', id: PROJECT_1, name: 'Triển khai Q4' }],
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.client}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <MeetingActionInboxDispatch
              slug="org-a"
              row={unassignedRow}
              canWrite
              projectsInstalled
              crmInstalled={false}
              linkedProject={null}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    await flushMicrotasks();

    const pushBtn = container.querySelector('[data-testid="inbox-push-project-toggle"]');
    expect(pushBtn?.textContent).toBe('Đẩy sang Dự án');
    await act(async () => {
      if (pushBtn) clickNode(pushBtn);
    });
    await flushMicrotasks();

    const popover = container.querySelector('[data-testid="inbox-push-project-popover"]');
    expect(popover).not.toBeNull();
    expect(popover?.querySelector('[data-testid="inbox-push-project-unassigned-hint"]')).not.toBeNull();
    const projectSelect = popover?.querySelector('[data-testid="inbox-push-project-select"]');
    expect(projectSelect?.querySelectorAll('option').some((o) => o.value === PROJECT_2)).toBe(true);
    const form = popover?.querySelector('form');
    await act(async () => {
      if (form) submitForm(form);
    });
    await flushMicrotasks();

    expect(mockState.acceptCalls).toHaveLength(1);
    expect(mockState.acceptCalls[0]).toMatchObject({
      itemId: ITEM_2,
      confirmed: true,
      positionId: SEAT_NAM,
      due: '2026-12-22',
    });
    expect(mockState.addTaskCalls).toHaveLength(1);
    expect(mockState.addTaskCalls[0]).toMatchObject({
      projectId: PROJECT_1,
      taskId: TASK_ACCEPTED,
    });
    expect(container.querySelector('[data-testid="inbox-project-linked-badge"]')?.textContent).toContain('Triển khai Q4');
  });

  it('requires editable title review for flagged unassigned items and still surfaces error toast if projects.addTask rejects after unmount', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    let rejectAddTask!: (err: Error) => void;
    mockState.addTaskHandler = () =>
      new Promise((_resolve, reject) => {
        rejectAddTask = reject;
      });

    const flaggedRow = makeRow({
      id: ITEM_2,
      assigned: false,
      taskId: null,
      taskStatus: null,
      title: 'Liên hệ Mã khách #88 xác nhận báo giá',
      flags: ['contact_in_title'],
      positions: [{ id: SEAT_NAM, title: 'Trưởng nhóm Kinh doanh' }],
      links: [{ kind: 'project', id: PROJECT_1, name: 'Triển khai Q4' }],
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.client}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <MeetingActionInboxDispatch
              slug="org-a"
              row={flaggedRow}
              canWrite
              projectsInstalled
              crmInstalled={false}
              linkedProject={null}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    await flushMicrotasks();

    const pushBtn = container.querySelector('[data-testid="inbox-push-project-toggle"]');
    await act(async () => {
      if (pushBtn) clickNode(pushBtn);
    });
    await flushMicrotasks();

    const titleInput = container.querySelector('[data-testid="inbox-push-project-title"]');
    expect(titleInput).not.toBeNull();
    await act(async () => {
      if (titleInput) typeInput(titleInput, 'Xác nhận báo giá khách hàng');
    });
    await flushMicrotasks();

    const popover = container.querySelector('[data-testid="inbox-push-project-popover"]');
    const form = popover?.querySelector('form');
    expect(form).not.toBeNull();
    await act(async () => {
      if (form) submitForm(form);
    });
    await flushMicrotasks();

    expect(mockState.acceptCalls).toHaveLength(1);
    expect(mockState.acceptCalls[0]).toMatchObject({ title: 'Xác nhận báo giá khách hàng' });
    expect(mockState.addTaskCalls).toHaveLength(1);

    // Unmount card BEFORE addTask rejects (simulating unassigned filter or group change while in flight).
    await act(async () => {
      root.render(null);
    });
    await act(async () => {
      rejectAddTask(new Error('PROJECT_ADD_TASK_FAILED'));
    });
    await flushMicrotasks();

    expect(mockState.toasts.some((t) => t.kind === 'error' && t.msg.includes('PROJECT_ADD_TASK_FAILED'))).toBe(true);
  });

  it('pushes to CRM Follow-Up with follow_up_needed, party search, and createNextStepTask: false for assigned items', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const assignedLinkedRow = makeRow({
      assigned: true,
      whenDate: '2026-12-20',
      links: [
        { kind: 'party', id: PARTY_1, name: 'Công ty Hoa Sen' },
        { kind: 'deal', id: DEAL_1, name: 'Gói kế toán năm' },
      ],
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.client}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <MeetingActionInboxDispatch
              slug="org-a"
              row={assignedLinkedRow}
              canWrite
              projectsInstalled={false}
              crmInstalled
              linkedProject={null}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    await flushMicrotasks();

    const crmBtn = container.querySelector('[data-testid="inbox-push-crm-toggle"]');
    await act(async () => {
      if (crmBtn) clickNode(crmBtn);
    });
    await flushMicrotasks();

    const dialog = container.querySelector('[data-testid="inbox-crm-dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.querySelector('[data-testid="inbox-crm-create-task"]')?.getAttribute('aria-checked')).toBe('false');
    expect(dialog?.querySelector('[data-testid="inbox-crm-already-assigned-hint"]')).not.toBeNull();
    expect(dialog?.querySelector('[data-testid="inbox-crm-linked-deal"]')?.textContent).toContain('Gói kế toán năm');

    // Search for a different customer via crm.parties.search, switch to PARTY_2 -> linked deal clears so DEAL_PARTY_MISMATCH cannot happen.
    const searchInput = dialog?.querySelector('[data-testid="inbox-crm-search-input"]');
    await act(async () => {
      if (searchInput) typeInput(searchInput, 'Á Châu');
    });
    await flushMicrotasks();
    expect(mockState.partySearchCalls.some((c) => c.q === 'Á Châu')).toBe(true);

    const partySelect = dialog?.querySelector('[data-testid="inbox-crm-party-select"]');
    await act(async () => {
      if (partySelect) setSelectValue(partySelect, PARTY_2);
    });
    await flushMicrotasks();
    expect(dialog?.querySelector('[data-testid="inbox-crm-linked-deal"]')).toBeNull();

    // Switch back to PARTY_1 -> linked deal reappears and is sent on submit.
    await act(async () => {
      if (partySelect) setSelectValue(partySelect, PARTY_1);
    });
    await flushMicrotasks();
    expect(dialog?.querySelector('[data-testid="inbox-crm-linked-deal"]')?.textContent).toContain('Gói kế toán năm');

    const form = dialog?.querySelector('[data-testid="inbox-crm-form"]');
    await act(async () => {
      if (form) submitForm(form);
    });
    await flushMicrotasks();

    expect(mockState.crmCreateCalls).toHaveLength(1);
    expect(mockState.crmCreateCalls[0]).toMatchObject({
      partyId: PARTY_1,
      dealId: DEAL_1,
      kind: 'call',
      outcome: 'follow_up_needed',
      nextStepDueOn: '2026-12-20',
      createNextStepTask: false,
    });
    expect(container.querySelector('[data-testid="inbox-crm-saved-badge"]')?.textContent).toBe('Đã lưu CRM');
  });

  it('rebuilds CRM summary from edited title and omits unverified dealId when linkedDealQuery fails or is pending', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    let rejectDeal!: (err: Error) => void;
    mockState.dealGetHandler = () =>
      new Promise((_resolve, reject) => {
        rejectDeal = reject;
      });

    const sensitiveRow = makeRow({
      assigned: true,
      title: 'Gửi báo giá nội bộ Mã nội bộ #99',
      whenDate: '2026-12-20',
      links: [
        { kind: 'party', id: PARTY_1, name: 'Công ty Hoa Sen' },
        { kind: 'deal', id: DEAL_1, name: 'Gói kế toán năm' },
      ],
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.client}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <MeetingActionInboxDispatch
              slug="org-a"
              row={sensitiveRow}
              canWrite
              projectsInstalled={false}
              crmInstalled
              linkedProject={null}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    await flushMicrotasks();

    const crmBtn = container.querySelector('[data-testid="inbox-push-crm-toggle"]');
    await act(async () => {
      if (crmBtn) clickNode(crmBtn);
    });
    await flushMicrotasks();

    const dialog = container.querySelector('[data-testid="inbox-crm-dialog"]');
    // While linkedDealQuery is pending, Confirm is disabled and dealId is not shown/assumed.
    const confirmBtn = dialog?.querySelector('[data-testid="inbox-crm-confirm"]');
    expect(confirmBtn?.disabled).toBe(true);
    expect(dialog?.querySelector('[data-testid="inbox-crm-linked-deal"]')).toBeNull();

    // Once linkedDealQuery fails, Confirm is re-enabled and dealId stays omitted to prevent 422 DEAL_PARTY_MISMATCH.
    await act(async () => {
      rejectDeal(new Error('DEAL_LOOKUP_FAILED'));
    });
    await flushMicrotasks();
    expect(confirmBtn?.disabled).toBe(false);

    // Edit title to redact sensitive phone number -> submitted summary must rebuild from edited title.
    const titleInput = dialog?.querySelector('[data-testid="inbox-crm-title"]');
    await act(async () => {
      if (titleInput) typeInput(titleInput, 'Gửi báo giá khách hàng Hoa Sen');
    });
    await flushMicrotasks();

    const form = dialog?.querySelector('[data-testid="inbox-crm-form"]');
    await act(async () => {
      if (form) submitForm(form);
    });
    await flushMicrotasks();

    expect(mockState.crmCreateCalls).toHaveLength(1);
    expect(mockState.crmCreateCalls[0]).toMatchObject({
      partyId: PARTY_1,
      title: 'Gửi báo giá khách hàng Hoa Sen',
      outcome: 'follow_up_needed',
    });
    expect(mockState.crmCreateCalls[0]?.dealId).toBeUndefined();
    expect(String(mockState.crmCreateCalls[0]?.summary ?? '')).toContain('Gửi báo giá khách hàng Hoa Sen');
    expect(String(mockState.crmCreateCalls[0]?.summary ?? '')).not.toContain('Mã nội bộ #99');
  });
});

describe('MeetingOpenActions Action Inbox integration: urgency pills, assignee/meeting filters, batched taskProjects (zero N+1) (#12887)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    mockState.client.clear();
    mockState.orgRole = 'member';
    mockState.modules = ['kernel', 'meetings', 'projects', 'crm'];
    mockState.openCalls = [];
    mockState.openHandler = null;
    mockState.addTaskHandler = null;
    mockState.dealGetHandler = null;
    mockState.taskProjectsCalls = [];
    mockState.taskProjectsResponse = [
      { taskId: TASK_1, project: { id: PROJECT_1, name: 'Triển khai Q4' } },
    ];
    mockState.openResponse = {
      rows: [
        makeRow({
          id: ITEM_1,
          meetingId: MEETING_1,
          meetingTitle: 'Họp giao ban tuần',
          title: 'Gửi báo giá gấp',
          whoUserId: USER_NAM,
          whenDate: YESTERDAY,
          overdue: true,
          assigned: true,
          taskId: TASK_1,
        }),
        makeRow({
          id: ITEM_2,
          meetingId: MEETING_2,
          meetingTitle: 'Họp khách Á Châu',
          title: 'Gọi xác nhận hôm nay',
          whoUserId: USER_LAN,
          whenDate: TODAY,
          overdue: false,
          assigned: true,
          taskId: TASK_2,
        }),
        makeRow({
          id: ITEM_3,
          meetingId: MEETING_2,
          meetingTitle: 'Họp khách Á Châu',
          title: 'Rà soát hợp đồng tuần này',
          whoUserId: USER_NAM,
          whenDate: IN_3_DAYS,
          overdue: false,
          assigned: false,
          taskId: null,
          taskStatus: null,
        }),
        makeRow({
          id: ITEM_4,
          meetingId: MEETING_1,
          meetingTitle: 'Họp giao ban tuần',
          title: 'Chuẩn bị kế hoạch tháng sau',
          whoUserId: USER_LAN,
          whenDate: IN_12_DAYS,
          overdue: false,
          assigned: true,
          taskHidden: true,
          taskId: null,
        }),
      ],
      hasMore: false,
      totalOpen: 4,
      overdueCount: 1,
      partyOptions: [],
      dealOptions: [],
      projectOptions: [],
    };
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('renders urgency pills with live counts, filters by urgency/assignee/meeting, and batches taskProjects in ONE call', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.client}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <MeetingOpenActions slug="org-a" />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    await flushMicrotasks();

    // Single batched taskProjects read containing ONLY readable accepted taskIds (TASK_1, TASK_2; excludes unaccepted & taskHidden).
    expect(mockState.taskProjectsCalls).toHaveLength(1);
    expect(mockState.taskProjectsCalls[0]?.taskIds).toEqual([TASK_1, TASK_2]);

    // Card 1 shows linked project badge from batched taskProjects read.
    const linkedBadges = container.querySelectorAll('[data-testid="inbox-project-linked-badge"]');
    expect(linkedBadges).toHaveLength(1);
    expect(linkedBadges[0]?.textContent).toContain('Triển khai Q4');

    // Card 4 (taskHidden: true) renders zero dispatch controls (fail-closed).
    const cards = container.querySelectorAll('[data-testid="open-action-card"]');
    expect(cards).toHaveLength(4);
    expect(cards[3]?.querySelector('[data-testid="inbox-dispatch-bar"]')).toBeNull();

    // Urgency pills show accurate live counts and 44px mobile targets.
    const allPill = container.querySelector('[data-testid="open-actions-urgency-all"]');
    const overduePill = container.querySelector('[data-testid="open-actions-urgency-overdue"]');
    const todayPill = container.querySelector('[data-testid="open-actions-urgency-today"]');
    const weekPill = container.querySelector('[data-testid="open-actions-urgency-this_week"]');
    expect(allPill?.textContent).toBe('Tất cả (4)');
    expect(overduePill?.textContent).toBe('Quá hạn (1)');
    expect(todayPill?.textContent).toBe('Hôm nay (1)');
    expect(weekPill?.textContent).toBe('Tuần này (2)');
    expect(overduePill?.className).toContain('max-md:min-h-11');

    // Click "Hôm nay" pill -> narrows to the 1 today item.
    await act(async () => {
      if (todayPill) clickNode(todayPill);
    });
    await flushMicrotasks();
    expect(container.querySelectorAll('[data-testid="open-action-card"]')).toHaveLength(1);
    expect(container.querySelector('[data-testid="open-action-card"]')?.textContent).toContain('Gọi xác nhận hôm nay');

    // Click "Tất cả", then filter by specific assignee (USER_NAM) and specific meeting (MEETING_2).
    await act(async () => {
      if (allPill) clickNode(allPill);
    });
    await flushMicrotasks();
    const assigneeSelect = container.querySelector('[data-testid="open-actions-assignee-select"]');
    const meetingSelect = container.querySelector('[data-testid="open-actions-meeting-select"]');
    expect(assigneeSelect).not.toBeNull();
    expect(meetingSelect).not.toBeNull();

    await act(async () => {
      if (assigneeSelect) setSelectValue(assigneeSelect, USER_NAM);
      if (meetingSelect) setSelectValue(meetingSelect, MEETING_2);
    });
    await flushMicrotasks();

    const filteredCards = container.querySelectorAll('[data-testid="open-action-card"]');
    expect(filteredCards).toHaveLength(1);
    expect(filteredCards[0]?.textContent).toContain('Rà soát hợp đồng tuần này');
  });

  it('hides all dispatch controls and skips projects.taskProjects when role is viewer', async () => {
    mockState.orgRole = 'viewer';
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.client}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <MeetingOpenActions slug="org-a" />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    await flushMicrotasks();

    expect(mockState.taskProjectsCalls).toHaveLength(0);
    expect(container.querySelector('[data-testid="inbox-dispatch-bar"]')).toBeNull();
  });

  it('sends urgency, assigneeUserId, and meetingId to server and shows whole-scope counts when hasMore is true', async () => {
    const overduePageRow = makeRow({
      id: ITEM_1,
      meetingId: MEETING_1,
      meetingTitle: 'Họp giao ban tuần',
      title: 'Gửi báo giá quá hạn',
      whoUserId: USER_NAM,
      whenDate: YESTERDAY,
      overdue: true,
      assigned: true,
      taskId: TASK_1,
    });
    const page2TodayRow = makeRow({
      id: ITEM_2,
      meetingId: MEETING_2,
      meetingTitle: 'Họp khách Á Châu',
      title: 'Gọi khách hôm nay (trang 2)',
      whoUserId: USER_LAN,
      whenDate: TODAY,
      overdue: false,
      assigned: true,
      taskId: TASK_2,
    });

    mockState.openHandler = (input) => ({
      rows: input.urgency === 'today' ? [page2TodayRow] : [overduePageRow],
      hasMore: input.urgency !== 'today',
      totalOpen: 45,
      overdueCount: 35,
      todayCount: 4,
      thisWeekCount: 8,
      partyOptions: [],
      dealOptions: [],
      projectOptions: [],
      assigneeOptions: [
        { id: USER_NAM, name: 'Anh Nam' },
        { id: USER_LAN, name: 'Chị Lan' },
      ],
      meetingOptions: [
        { id: MEETING_1, name: 'Họp giao ban tuần' },
        { id: MEETING_2, name: 'Họp khách Á Châu' },
      ],
    });

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.client}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <MeetingOpenActions slug="org-a" />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    await flushMicrotasks();

    // Whole-scope counts reflect all 45 open items across pages, not only page 1's 1 overdue row.
    expect(container.querySelector('[data-testid="open-actions-urgency-all"]')?.textContent).toBe('Tất cả (45)');
    expect(container.querySelector('[data-testid="open-actions-urgency-overdue"]')?.textContent).toBe('Quá hạn (35)');
    expect(container.querySelector('[data-testid="open-actions-urgency-today"]')?.textContent).toBe('Hôm nay (4)');
    expect(container.querySelector('[data-testid="open-actions-urgency-this_week"]')?.textContent).toBe('Tuần này (8)');

    // Clicking "Hôm nay (4)" queries server with urgency: 'today' and renders today's item from page 2.
    const todayPill = container.querySelector('[data-testid="open-actions-urgency-today"]');
    await act(async () => {
      if (todayPill) clickNode(todayPill);
    });
    await flushMicrotasks();
    expect(mockState.openCalls.at(-1)).toMatchObject({ urgency: 'today' });
    expect(container.querySelector('[data-testid="open-action-card"]')?.textContent).toContain('Gọi khách hôm nay (trang 2)');

    // Selecting specific assignee and meeting sends both IDs to the server.
    const assigneeSelect = container.querySelector('[data-testid="open-actions-assignee-select"]');
    const meetingSelect = container.querySelector('[data-testid="open-actions-meeting-select"]');
    await act(async () => {
      if (assigneeSelect) setSelectValue(assigneeSelect, USER_LAN);
      if (meetingSelect) setSelectValue(meetingSelect, MEETING_2);
    });
    await flushMicrotasks();
    expect(mockState.openCalls.at(-1)).toMatchObject({
      urgency: 'today',
      assigneeUserId: USER_LAN,
      meetingId: MEETING_2,
    });
  });
});
