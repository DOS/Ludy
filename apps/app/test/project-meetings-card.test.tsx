// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted DOM tests for ProjectMeetingsCard bidirectional actions, ADR-0047 lazy recorder-only picker,
// backward-compatibility/viewer invariants, ProjectTasksFromSourceDialog pre-targeting, and workbench helpers (#12116).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_TIME_ZONE, type ProjectMeeting } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { setCurrentOrg } from '../src/lib/http-fetch.ts';
import { setOrgModules } from '../src/lib/org-modules.ts';
import {
  PROJECT_RECORD_TITLE_MAX,
  buildProjectMeetingRecordSearch,
  filterLinkableProjectMeetings,
  resolveMeetingLinkTarget,
} from '../src/lib/project-meetings-workbench.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type AddLinkInput = { meetingId: string; kind: string; targetId: string };
type ListMeetingRow = {
  id: string;
  title: string;
  startedAt: string | null;
  recorderUserId: string;
};

const PROJECT_1 = '01900000-0000-7000-8000-000000012116';
const MEETING_1 = '01900000-0000-7000-8000-000000012101';
const MEETING_2 = '01900000-0000-7000-8000-000000012102';
const MEETING_OLD = '01900000-0000-7000-8000-000000012104';
const MEETING_OTHER = '01900000-0000-7000-8000-000000012103';
const CONV_1 = '01900000-0000-7000-8000-000000012301';
const CONV_MISSING = '01900000-0000-7000-8000-000000012399';
const USER_ME = '01900000-0000-7000-8000-000000012901';
const USER_OTHER = '01900000-0000-7000-8000-000000012902';

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  modules: ['kernel', 'crm', 'meetings', 'projects', 'notes'] as string[],
  params: { slug: 'acme' } as Record<string, unknown> | undefined,
  orgRole: 'member' as string,
  listMeetingsCalls: 0,
  meGetCalls: 0,
  projectCardRows: [] as ProjectMeeting[],
  listMeetingsRows: [] as ListMeetingRow[],
  listMeetingsImpl: null as null | (() => Promise<ListMeetingRow[]>),
  conversationsRows: [] as Array<{ id: string; channel: string; customerName: string | null; subject: string | null; lastMessageAt: string | null; unreadCount: number; status: string }>,
  addLinkCalls: [] as AddLinkInput[],
  addLinkError: null as unknown,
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
                  return { orgId: 'org-acme', slug: String(state.params?.slug ?? 'acme'), role: state.orgRole };
                }
                if (route === 'me.get') {
                  state.meGetCalls += 1;
                  return { userId: USER_ME };
                }
                if (route === 'meetings.list') {
                  state.listMeetingsCalls += 1;
                  if (state.listMeetingsImpl) return state.listMeetingsImpl();
                  return state.listMeetingsRows;
                }
                if (route === 'meetings.links.projectCard') {
                  return state.projectCardRows;
                }
                if (route === 'projects.tasksFromSourceStatus') {
                  return { available: true, reason: null, resetOn: null };
                }
                if (route === 'ai.meter') {
                  return { aiOn: true, state: 'ok', scope: null, percent: 0, resetAt: '2026-12-31T00:00:00.000Z' };
                }
                if (route === 'notes.list') {
                  return [];
                }
                if (route === 'conversations.list') {
                  return { conversations: state.conversationsRows, more: false };
                }
                return [];
              },
            };
          };
        }
        return node([...path, prop]);
      },
    });
  const api = node([]);
  return {
    orpc: api,
    client: {
      meetings: {
        links: {
          add: async (input: AddLinkInput) => {
            state.addLinkCalls.push(input);
            if (state.addLinkError !== null) throw state.addLinkError;
            return { id: 'link-new', ...input };
          },
        },
      },
    },
    clientForOrg: () => api,
    queryClient: state.queryClient,
    errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: state.modules }),
}));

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
        .replace('$slug', params?.slug ?? '')
        .replace('$id', params?.id ?? '');
      const qs = search ? `?${new URLSearchParams(search).toString()}` : '';
      return createElement('a', { href: `${resolved}${qs}`, ...rest }, children);
    },
  };
});

vi.mock('../src/components/meeting-project-status.tsx', async () => {
  const { createElement } = await import('react');
  return {
    MeetingProjectStatus: ({ projectId }: { projectId: string }) =>
      createElement('div', { 'data-testid': 'meeting-project-status-stub', 'data-project': projectId }),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ProjectMeetingsCard } = await import('../src/components/project-meetings-card.tsx');
const { ProjectTasksFromSourceBody } = await import('../src/components/project-tasks-from-source-dialog.tsx');

const domHarness = createScopedDomHarness();
const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function wrap(node: ReactNode, locale: 'vi' | 'en' = 'vi') {
  return (
    <StrictMode>
      <QueryClientProvider client={state.queryClient}>
        <IntlProvider locale={locale} timeZone={DEFAULT_TIME_ZONE} messages={catalog(locale)}>
          {node}
        </IntlProvider>
      </QueryClientProvider>
    </StrictMode>
  );
}

async function mount(node: ReactNode, locale: 'vi' | 'en' = 'vi'): Promise<{ container: FakeDomNode; root: Root }> {
  const body = domHarness.installScopedDom();
  (globalThis.document as unknown as Record<string, unknown>).oninput = null;
  (globalThis.document as unknown as Record<string, unknown>).onchange = null;
  const container = new FakeDomNode(1, 'div');
  body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  domHarness.setMountedRoot(root);
  await act(async () => {
    root.render(wrap(node, locale));
    await flush();
  });
  return { container, root };
}

async function click(node: FakeDomNode | null | undefined): Promise<void> {
  if (!node) throw new Error('Expected DOM node to click');
  await act(async () => {
    node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    await flush(3);
  });
}

async function selectOption(selectNode: FakeDomNode | null | undefined, value: string): Promise<void> {
  if (!selectNode) throw new Error('Expected select node');
  await act(async () => {
    valueSetter.call(selectNode, value);
    for (const opt of selectNode.querySelectorAll('option')) {
      opt.selected = opt.value === value;
    }
    selectNode.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    await flush(2);
  });
}

function makeProjectRow(over: Partial<ProjectMeeting> = {}): ProjectMeeting {
  return {
    meetingId: MEETING_1,
    title: 'Họp khởi động dự án',
    startedAt: '2026-12-20T03:00:00.000Z',
    visibility: 'org',
    decisions: 2,
    openItems: 1,
    ...over,
  };
}

describe('project-meetings-workbench pure helpers (#12116)', () => {
  it('filters linkable meetings strictly to recorder-owned unlinked rows and fails closed without currentUserId', () => {
    const rows: ListMeetingRow[] = [
      { id: MEETING_1, title: 'Already linked', startedAt: null, recorderUserId: USER_ME },
      { id: MEETING_2, title: 'Owned & unlinked', startedAt: '2026-12-21T03:00:00.000Z', recorderUserId: USER_ME },
      { id: MEETING_OTHER, title: 'Other recorder private', startedAt: null, recorderUserId: USER_OTHER },
    ];
    const linked = new Set([MEETING_1]);
    expect(filterLinkableProjectMeetings(rows, linked, USER_ME).map((r) => r.id)).toEqual([MEETING_2]);
    expect(filterLinkableProjectMeetings(rows, linked, undefined)).toEqual([]);
    expect(filterLinkableProjectMeetings(rows, linked, null)).toEqual([]);
    expect(filterLinkableProjectMeetings(rows, linked, '   ')).toEqual([]);
  });

  it('builds sanitized record search params for a project and rejects unsafe projectId', () => {
    expect(buildProjectMeetingRecordSearch(PROJECT_1, '  Triển khai\u202E ERP  ')).toEqual({
      projectId: PROJECT_1,
      title: 'Triển khai ERP',
    });
    expect(buildProjectMeetingRecordSearch(PROJECT_1, '   ')).toEqual({ projectId: PROJECT_1 });
    expect(buildProjectMeetingRecordSearch(PROJECT_1)).toEqual({ projectId: PROJECT_1 });
    const longTitle = 'A'.repeat(PROJECT_RECORD_TITLE_MAX + 50);
    expect(buildProjectMeetingRecordSearch(PROJECT_1, longTitle)?.title).toHaveLength(PROJECT_RECORD_TITLE_MAX);
    expect(buildProjectMeetingRecordSearch('../bad', 'Test')).toBeNull();
    expect(buildProjectMeetingRecordSearch('  ', 'Test')).toBeNull();
  });

  it('resolves deep-link targets for party, deal, and project while guarding modules, slug, and targetId', () => {
    const allOn = { crmOn: true, projectsOn: true };
    expect(resolveMeetingLinkTarget({ kind: 'party', targetId: 'p1' }, 'acme', allOn)).toEqual({
      kind: 'party',
      to: '/$slug/contacts',
      params: { slug: 'acme' },
      search: { c: 'p1' },
    });
    expect(resolveMeetingLinkTarget({ kind: 'deal', targetId: 'd1' }, 'acme', allOn)).toEqual({
      kind: 'deal',
      to: '/$slug/deals',
      params: { slug: 'acme' },
      search: { deal: 'd1' },
    });
    expect(resolveMeetingLinkTarget({ kind: 'project', targetId: PROJECT_1 }, 'acme', allOn)).toEqual({
      kind: 'project',
      to: '/$slug/projects/$id',
      params: { slug: 'acme', id: PROJECT_1 },
    });
    expect(resolveMeetingLinkTarget({ kind: 'calendar_event', targetId: 'e1' }, 'acme', allOn)).toBeNull();
    expect(resolveMeetingLinkTarget({ kind: 'party', targetId: 'p1' }, 'acme', { crmOn: false, projectsOn: true })).toBeNull();
    expect(resolveMeetingLinkTarget({ kind: 'deal', targetId: 'd1' }, 'acme', { crmOn: false, projectsOn: true })).toBeNull();
    expect(resolveMeetingLinkTarget({ kind: 'project', targetId: PROJECT_1 }, 'acme', { crmOn: true, projectsOn: false })).toBeNull();
    expect(resolveMeetingLinkTarget({ kind: 'party', targetId: '../escape' }, 'acme', allOn)).toBeNull();
    expect(resolveMeetingLinkTarget({ kind: 'party', targetId: 'p1' }, '..', allOn)).toBeNull();
  });
});

describe('ProjectMeetingsCard bidirectional actions & invariants (#12116)', () => {
  beforeEach(() => {
    state.queryClient.clear();
    state.modules = ['kernel', 'crm', 'meetings', 'projects', 'notes'];
    state.params = { slug: 'acme' };
    state.orgRole = 'member';
    state.listMeetingsCalls = 0;
    state.meGetCalls = 0;
    state.projectCardRows = [];
    state.listMeetingsRows = [];
    state.listMeetingsImpl = null;
    state.conversationsRows = [];
    state.addLinkCalls = [];
    state.addLinkError = null;
    setCurrentOrg('acme');
    setOrgModules(state.modules);
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    setCurrentOrg(null);
  });

  it('preserves null return when empty without showEmptyActions, and always returns null for viewer', () => {
    state.queryClient.setQueryData(operationKey(['org', 'get'], undefined, 'query'), { orgId: 'org-acme', slug: 'acme', role: 'member' });
    state.queryClient.setQueryData(operationKey(['meetings', 'links', 'projectCard'], { projectId: PROJECT_1 }, 'query'), []);
    expect(renderToStaticMarkup(wrap(<ProjectMeetingsCard projectId={PROJECT_1} />))).toBe('');

    state.queryClient.setQueryData(operationKey(['org', 'get'], undefined, 'query'), { orgId: 'org-acme', slug: 'acme', role: 'viewer' });
    state.queryClient.setQueryData(operationKey(['meetings', 'links', 'projectCard'], { projectId: PROJECT_1 }, 'query'), [makeProjectRow()]);
    expect(
      renderToStaticMarkup(
        wrap(
          <ProjectMeetingsCard
            projectId={PROJECT_1}
            projectName="Triển khai ERP"
            showEmptyActions
            onExtractTasksFromMeeting={() => {}}
          />,
        ),
      ),
    ).toBe('');
  });

  it('loads meetings.list and me.get lazily on picker open, enforces recorder-only filter, links meeting, and builds record-new URL', async () => {
    state.projectCardRows = [];
    state.listMeetingsRows = [
      { id: MEETING_2, title: 'Họp chốt phạm vi', startedAt: '2026-12-21T03:00:00.000Z', recorderUserId: USER_ME },
      { id: MEETING_OTHER, title: 'Cuộc họp riêng người khác', startedAt: '2026-12-21T04:00:00.000Z', recorderUserId: USER_OTHER },
    ];

    const { container } = await mount(
      <ProjectMeetingsCard projectId={PROJECT_1} projectName="Triển khai ERP" showEmptyActions />,
    );

    expect(container.querySelector('[data-testid="project-meetings"]')).toBeNull();
    expect(container.querySelector('[data-testid="project-meetings-empty-card"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="project-meetings-empty"]')?.textContent).toContain(
      viMessages.projects.meetingsCard.empty,
    );
    // ADR-0047 lazy loading: zero calls before picker is opened.
    expect(state.listMeetingsCalls).toBe(0);
    expect(state.meGetCalls).toBe(0);

    const recordLink = container.querySelector('[data-testid="project-meetings-record-new"]');
    expect(recordLink?.getAttribute('href')).toBe(
      `/acme/meetings/record?projectId=${PROJECT_1}&title=Tri%E1%BB%83n+khai+ERP`,
    );
    expect(recordLink?.className).toContain('max-md:min-h-11');

    const toggleBtn = container.querySelector('[data-testid="project-meetings-toggle-picker"]');
    expect(toggleBtn?.className).toContain('max-md:min-h-11');
    await click(toggleBtn);

    expect(state.listMeetingsCalls).toBe(1);
    expect(state.meGetCalls).toBe(1);

    const select = container.querySelector('[data-testid="project-meetings-select"]');
    expect(select).not.toBeNull();
    const optionValues = select!.querySelectorAll('option').map((o) => o.value);
    expect(optionValues).toEqual(['', MEETING_2]);
    expect(container.textContent).not.toContain('Cuộc họp riêng người khác');

    await selectOption(select, MEETING_2);
    const pickerForm = container.querySelector('[data-testid="project-meetings-picker"]');
    await act(async () => {
      pickerForm?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flush(4);
    });

    expect(state.addLinkCalls).toEqual([{ meetingId: MEETING_2, kind: 'project', targetId: PROJECT_1 }]);
    expect(container.querySelector('[data-testid="project-meetings-picker"]')).toBeNull();
  });

  it('renders 1-click extract tasks button with >=44px mobile target and Label-in-Name aria-label on each linked row', async () => {
    state.projectCardRows = [makeProjectRow({ meetingId: MEETING_1, title: 'Họp tuần 1' })];
    const extracted: Array<{ id: string; title?: string | undefined }> = [];

    const { container } = await mount(
      <ProjectMeetingsCard
        projectId={PROJECT_1}
        projectName="Triển khai ERP"
        showEmptyActions
        onExtractTasksFromMeeting={(id, title) => extracted.push({ id, title })}
      />,
    );

    expect(container.querySelector('[data-testid="project-meetings"]')).not.toBeNull();
    const btn = container.querySelector('[data-testid="project-meeting-extract-tasks"]');
    expect(btn).not.toBeNull();
    expect(btn?.className).toContain('max-md:min-h-11');
    expect(btn?.textContent).toBe(viMessages.projects.meetingsCard.extractTasks);
    // WCAG 2.5.3 Label in Name: visible label is a prefix of aria-label.
    expect(btn?.getAttribute('aria-label')?.startsWith(viMessages.projects.meetingsCard.extractTasks)).toBe(true);
    expect(btn?.getAttribute('aria-label')).toContain('Họp tuần 1');

    await click(btn);
    expect(extracted).toEqual([{ id: MEETING_1, title: 'Họp tuần 1' }]);
  });

  it('pre-targets ProjectTasksFromSourceBody to initialTab=meeting and initialSourceId even after async meetings load', async () => {
    const gate = deferred<ListMeetingRow[]>();
    state.listMeetingsImpl = () => gate.promise;

    const { container } = await mount(
      <ProjectTasksFromSourceBody
        open
        onClose={() => {}}
        slug="acme"
        projectId={PROJECT_1}
        initialTab="meeting"
        initialSourceId={MEETING_2}
      />,
    );

    const meetingTab = container.querySelector('[data-testid="project-tasks-source-tab-meeting"]');
    expect(meetingTab?.getAttribute('aria-selected')).toBe('true');

    await act(async () => {
      gate.resolve([
        { id: MEETING_1, title: 'Họp 1', startedAt: null, recorderUserId: USER_ME },
        { id: MEETING_2, title: 'Họp 2 được chọn sẵn', startedAt: null, recorderUserId: USER_ME },
      ]);
      await flush(4);
    });

    const select = container.querySelector('[data-testid="project-tasks-source-select"]');
    expect(select?.value).toBe(MEETING_2);
  });

  it('preserves initialSourceId when a kept-mounted ProjectTasksFromSourceBody reopens onto meeting tab from cached notes', async () => {
    state.listMeetingsRows = [
      { id: MEETING_1, title: 'Họp 1', startedAt: null, recorderUserId: USER_ME },
      { id: MEETING_2, title: 'Họp 2 được chọn lại', startedAt: null, recorderUserId: USER_ME },
    ];
    const { container, root } = await mount(
      <ProjectTasksFromSourceBody open={false} onClose={() => {}} slug="acme" projectId={PROJECT_1} />,
    );

    await act(async () => {
      root.render(
        wrap(
          <ProjectTasksFromSourceBody
            open
            onClose={() => {}}
            slug="acme"
            projectId={PROJECT_1}
            initialTab="meeting"
            initialSourceId={MEETING_2}
          />,
        ),
      );
      await flush(6);
    });

    const meetingTab = container.querySelector('[data-testid="project-tasks-source-tab-meeting"]');
    expect(meetingTab?.getAttribute('aria-selected')).toBe('true');
    const select = container.querySelector('[data-testid="project-tasks-source-select"]');
    expect(select?.value).toBe(MEETING_2);
  });

  it('keeps an explicitly targeted older meeting selected when absent from meetings.list (never silently falls back to sourceOptions[0])', async () => {
    state.listMeetingsRows = [
      { id: MEETING_1, title: 'Họp mới nhất', startedAt: null, recorderUserId: USER_ME },
      { id: MEETING_2, title: 'Họp khác', startedAt: null, recorderUserId: USER_ME },
    ];

    const { container } = await mount(
      <ProjectTasksFromSourceBody
        open
        onClose={() => {}}
        slug="acme"
        projectId={PROJECT_1}
        initialTab="meeting"
        initialSourceId={MEETING_OLD}
        initialSourceTitle="Họp khởi động năm ngoái"
      />,
    );

    const select = container.querySelector('[data-testid="project-tasks-source-select"]');
    expect(select?.value).toBe(MEETING_OLD);
    expect(select?.textContent).toContain('Họp khởi động năm ngoái');
    const askBtn = container.querySelector('[data-testid="project-tasks-source-ask"]');
    expect(askBtn?.hasAttribute('disabled')).toBe(false);
  });

  it('leaves selection empty instead of falling back to an unrelated source when an explicit non-meeting initialSourceId is absent', async () => {
    state.conversationsRows = [
      {
        id: CONV_1,
        channel: 'web',
        customerName: 'Khách hàng khác',
        subject: 'Hội thoại khác',
        lastMessageAt: '2026-12-20T00:00:00.000Z',
        unreadCount: 0,
        status: 'open',
      },
    ];

    const { container } = await mount(
      <ProjectTasksFromSourceBody
        open
        onClose={() => {}}
        slug="acme"
        projectId={PROJECT_1}
        initialTab="conversation"
        initialSourceId={CONV_MISSING}
      />,
    );

    const select = container.querySelector('[data-testid="project-tasks-source-select"]');
    expect(select?.value).toBe('');
    const askBtn = container.querySelector('[data-testid="project-tasks-source-ask"]');
    expect(askBtn?.hasAttribute('disabled')).toBe(true);
  });

  it('has VI and EN parity for projects.meetingsCard without em dashes', () => {
    const viKeys = Object.keys(viMessages.projects.meetingsCard).sort();
    const enKeys = Object.keys(en.projects.meetingsCard).sort();
    expect(viKeys).toEqual(enKeys);
    for (const key of viKeys as Array<keyof typeof en.projects.meetingsCard>) {
      expect(viMessages.projects.meetingsCard[key]).toBeTruthy();
      expect(en.projects.meetingsCard[key]).toBeTruthy();
      expect(viMessages.projects.meetingsCard[key]).not.toContain('\u2014');
      expect(en.projects.meetingsCard[key]).not.toContain('\u2014');
    }
  });
});
