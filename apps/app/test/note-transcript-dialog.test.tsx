// SPDX-License-Identifier: AGPL-3.0-only
// Wave 23 Slice 3 (#9410, Refs #9407): unit, SSR, and mounted FakeDOM tests for
// NotesMeetingsHub transcript drop trigger (writer-gated, hidden in trash, works without meetings app),
// NoteTranscriptDialog lazy parsing, deterministic fallback preserving manual edits (#9293 lesson),
// Project Notebook default routing, org/epoch mutation safety (#9331), partial retry, and EN/VI copy checks.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MODULE_SCREENS,
  type NoteTranscriptProposeResult,
  type NoteVyStatus,
  type NotebookSummary,
  type ProjectSummary,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';
import * as importLib from '../src/lib/note-transcript-import.ts';
import type { NotesSearch } from '../src/lib/notes.ts';
import {
  clearPendingNotesNav,
  getDefaultMeetingNotebookPref,
  getProjectDefaultNotebook,
  setDefaultMeetingNotebookPref,
  setProjectDefaultNotebook,
} from '../src/lib/notes-nav-prefs.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const PROJECT_A_ID = '22222222-2222-4222-8222-222222222222';
const PROJECT_B_ID = '33333333-3333-4333-8333-333333333333';
const NB_ORG_ID = '44444444-4444-4444-8444-444444444444';
const NB_PRIVATE_ID = '55555555-5555-4555-8555-555555555555';
const NOTE_CREATED_ID = '66666666-6666-4666-8666-666666666666';

const testState = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  search: {} as NotesSearch,
  meetingsInstalled: true,
  projectsInstalled: true,
  liveOrgSlug: 'demo' as string | null,
  toastSpy: vi.fn(() => 1),
  invalidateSpy: vi.fn(async () => undefined),
  proposeSpy: vi.fn<(input: Record<string, unknown>) => Promise<NoteTranscriptProposeResult>>(),
  noteGetSpy: vi.fn<(input: Record<string, unknown>) => Promise<{ id: string; revision: number }>>(),
  noteCreateSpy: vi.fn<(input: Record<string, unknown>) => Promise<{ noteId: string; revision: number }>>(),
  projectCreateTaskSpy: vi.fn<(input: Record<string, unknown>) => Promise<{ projectId: string; taskId: string }>>(),
  confirmTasksFromNoteSpy: vi.fn<(input: Record<string, unknown>) => Promise<{ projectId: string; noteId: string; createdCount: number; linkedCount: number; taskIds: string[] }>>(),
  todoCreateSpy: vi.fn<(input: Record<string, unknown>) => Promise<{ todoId: string; revision: number }>>(),
  todoAcceptSpy: vi.fn<(input: Record<string, unknown>) => Promise<{ noteId: string; created: number; todoIds: string[] }>>(),
  noteLinkAddSpy: vi.fn<(input: Record<string, unknown>) => Promise<{ noteId: string; linkId: string }>>(),
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({
    modules: Object.keys(MODULE_SCREENS).filter(
      (m) => (m !== 'meetings' || testState.meetingsInstalled) && (m !== 'projects' || testState.projectsInstalled),
    ),
    mcpEnabled: true,
    supportUrl: 'mailto:support@example.com',
    statusPage: true,
  }),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'https://app.ludy.vn',
}));

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => `date:${v.slice(0, 10)}`,
    dateTime: (v: string) => v,
    number: (v: number | bigint | string) => String(v),
  }),
  useLocaleSetting: () => ({ locale: 'vi', setLocale: () => undefined }),
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (...args: unknown[]) => testState.toastSpy(...(args as [])),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.client = new QC({
    defaultOptions: {
      queries: { retry: false, retryOnMount: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  const origInvalidate = testState.client.invalidateQueries.bind(testState.client);
  testState.client.invalidateQueries = ((...args: Parameters<typeof origInvalidate>) => {
    void testState.invalidateSpy();
    return origInvalidate(...args);
  }) as typeof testState.client.invalidateQueries;
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts && 'input' in opts ? [...path, opts.input] : [...path, {}],
            queryFn: () => Promise.reject(new Error(`not fetched in unit test: ${path.join('.')}`)),
          });
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts && 'input' in opts ? [...path, opts.input] : path);
        }
        if (path.join('.') === 'notes' && prop === 'proposeFromTranscript') {
          return (input: Record<string, unknown>) => testState.proposeSpy(input);
        }
        if (path.join('.') === 'notes' && prop === 'get') {
          return (input: Record<string, unknown>) => testState.noteGetSpy(input);
        }
        if (path.join('.') === 'notes' && prop === 'create') {
          return (input: Record<string, unknown>) => testState.noteCreateSpy(input);
        }
        if (path.join('.') === 'notes' && prop === 'linkAdd') {
          return (input: Record<string, unknown>) => testState.noteLinkAddSpy(input);
        }
        if (path.join('.') === 'notes.todos' && prop === 'create') {
          return (input: Record<string, unknown>) => testState.todoCreateSpy(input);
        }
        if (path.join('.') === 'notes.todos' && prop === 'acceptSuggestions') {
          return (input: Record<string, unknown>) => testState.todoAcceptSpy(input);
        }
        if (path.join('.') === 'projects' && prop === 'createTask') {
          return (input: Record<string, unknown>) => testState.projectCreateTaskSpy(input);
        }
        if (path.join('.') === 'projects' && prop === 'confirmTasksFromNote') {
          return (input: Record<string, unknown>) => testState.confirmTasksFromNoteSpy(input);
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    clientForOrg: () => node([]),
    queryClient: testState.client,
    getCurrentOrg: () => testState.liveOrgSlug,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e ?? '')),
  };
});

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({
      to,
      params,
      children,
      ...rest
    }: {
      to: string;
      params?: Record<string, string>;
      children?: ReactNode;
    } & Record<string, unknown>) => {
      const href = to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? '');
      return createElement('a', { href, ...rest }, children);
    },
    useParams: () => ({ slug: testState.liveOrgSlug ?? 'demo' }),
    useSearch: () => testState.search,
    useLocation: () => ({ pathname: '/demo/notes', searchStr: '' }),
    useNavigate: () => vi.fn(async () => undefined),
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const React = await import('react');
  const DialogCtx = React.createContext<{ open: boolean; setOpen: (next: boolean) => void }>({
    open: false,
    setOpen: () => undefined,
  });
  return {
    Dialog: ({
      open = false,
      onOpenChange,
      children,
    }: {
      open?: boolean;
      onOpenChange?: (next: boolean) => void;
      children?: ReactNode;
    }) =>
      React.createElement(
        DialogCtx.Provider,
        { value: { open, setOpen: (next: boolean) => onOpenChange?.(next) } },
        children,
      ),
    DialogContent: ({
      children,
      closeLabel: _closeLabel,
      ...rest
    }: {
      children?: ReactNode;
      closeLabel?: string;
    } & Record<string, unknown>) => {
      const { open } = React.useContext(DialogCtx);
      return open ? React.createElement('div', { role: 'dialog', ...rest }, children) : null;
    },
    DialogHeader: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
      React.createElement('div', rest, children),
    DialogTitle: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
      React.createElement('h2', rest, children),
    DialogDescription: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
      React.createElement('p', rest, children),
    DialogFooter: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
      React.createElement('div', rest, children),
  };
});

vi.mock('@ludy/ui/components/checkbox', async () => {
  const React = await import('react');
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
    } & Record<string, unknown>) =>
      React.createElement('input', {
        type: 'checkbox',
        checked: Boolean(checked),
        disabled: Boolean(disabled),
        onChange: (e: { target: { checked: boolean } }) => onCheckedChange?.(e.target.checked),
        ...rest,
      }),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { NoteTranscriptDialog } = await import('../src/components/notes/note-transcript-dialog.tsx');
const { NotesMeetingsHub } = await import('../src/components/notes-meetings-hub.tsx');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function renderWithIntl(locale: 'vi' | 'en', node: ReactNode): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.client}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function makeNotebook(overrides: Partial<NotebookSummary> & { id: string; name: string }): NotebookSummary {
  return {
    authorUserId: 'u-1',
    mine: true,
    editable: true,
    visibility: 'org',
    stackName: null,
    pinned: false,
    sortKey: 'a0',
    noteCount: 0,
    revision: 1,
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    ...overrides,
  };
}

function makeProject(overrides: Partial<ProjectSummary> & { id: string; name: string }): ProjectSummary {
  return {
    description: null,
    ownerUserId: 'u-1',
    ownerName: 'Minh',
    status: 'active',
    visibility: 'org',
    targetOn: null,
    memberCount: 1,
    openTaskCount: 0,
    doneTaskCount: 0,
    canManage: true,
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    ...overrides,
  };
}

function seedQueries(opts: {
  status?: NoteVyStatus;
  aiOn?: boolean;
  projects?: ProjectSummary[];
} = {}) {
  testState.client.setQueryData(
    ['notes', 'proposeFromTranscriptStatus', {}],
    opts.status ?? { available: true, reason: null, resetOn: null },
  );
  testState.client.setQueryData(['ai', 'meter', { module: 'notes' }], {
    aiOn: opts.aiOn ?? true,
    state: 'ok',
    resetAt: '2027-01-01T00:00:00.000Z',
    percent: 5,
  });
  testState.client.setQueryData(['projects', 'list', {}], {
    projects: opts.projects ?? [
      makeProject({ id: PROJECT_A_ID, name: 'Dự án Alpha' }),
      makeProject({ id: PROJECT_B_ID, name: 'Dự án Beta' }),
    ],
  });
}

function setInputValue(node: FakeDomNode, next: string) {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, next);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode, next: string) {
  for (const opt of node.options) {
    opt.selected = opt.value === next;
  }
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode | null) {
  expect(node).not.toBeNull();
  node!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
}

describe('NotesMeetingsHub & NoteTranscriptDialog (#9410)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    testState.client.clear();
    testState.meetingsInstalled = true;
    testState.projectsInstalled = true;
    testState.liveOrgSlug = 'demo';
    testState.toastSpy.mockReset();
    testState.invalidateSpy.mockReset();
    testState.proposeSpy.mockReset();
    testState.noteGetSpy.mockReset();
    testState.noteGetSpy.mockResolvedValue({ id: NOTE_CREATED_ID, revision: 1 });
    testState.noteCreateSpy.mockReset();
    testState.projectCreateTaskSpy.mockReset();
    testState.confirmTasksFromNoteSpy.mockReset();
    testState.todoCreateSpy.mockReset();
    testState.todoAcceptSpy.mockReset();
    testState.noteLinkAddSpy.mockReset();
    clearPendingNotesNav();
    const store = new Map<string, string>();
    const g = globalThis as unknown as Record<string, unknown>;
    g.localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    };
    g.dispatchEvent = () => true;
    g.window = globalThis;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await domHarness.teardownScopedDom();
    const g = globalThis as unknown as Record<string, unknown>;
    delete g.localStorage;
    delete g.dispatchEvent;
    delete g.window;
  });

  async function mountNode(locale: 'vi' | 'en', element: ReactNode): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    const docRecord = globalThis.document as unknown as Record<string, unknown>;
    docRecord.oninput = null;
    docRecord.onchange = null;
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.client}>
          <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
            {element}
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    return container;
  }

  it('renders transcript drop trigger in NotesMeetingsHub even without meetings module, hidden for viewer & trash', () => {
    testState.meetingsInstalled = false;
    const notebooks = [makeNotebook({ id: NB_ORG_ID, name: 'Sổ chung' })];

    const writerHtml = renderWithIntl(
      'vi',
      <NotesMeetingsHub
        slug="demo"
        writer={true}
        inTrash={false}
        existingNotes={[]}
        notebooks={notebooks}
        onOpenNote={() => undefined}
      />,
    );
    expect(writerHtml).toContain('data-testid="notes-hub-transcript-import-btn"');
    expect(writerHtml).not.toContain('data-testid="notes-meetings-hub-unsaved"');

    const trashHtml = renderWithIntl(
      'vi',
      <NotesMeetingsHub
        slug="demo"
        writer={true}
        inTrash={true}
        existingNotes={[]}
        notebooks={notebooks}
        onOpenNote={() => undefined}
      />,
    );
    expect(trashHtml).toBe('');

    const viewerHtml = renderWithIntl(
      'en',
      <NotesMeetingsHub
        slug="demo"
        writer={false}
        inTrash={false}
        existingNotes={[]}
        notebooks={notebooks}
        onOpenNote={() => undefined}
      />,
    );
    expect(viewerHtml).toBe('');
  });

  it('skips transcript parsing completely when dialog is closed (lazy parsing)', async () => {
    const parseSpy = vi.spyOn(importLib, 'buildClientTranscriptProposalPreview');
    seedQueries();

    await mountNode(
      'vi',
      <NoteTranscriptDialog
        open={false}
        onOpenChange={() => undefined}
        slug="demo"
        notebooks={[]}
      />,
    );

    expect(parseSpy).not.toHaveBeenCalled();
  });

  it('preserves user edits when @Vy falls back to deterministic, and switches to ProposalSurface on AI success', async () => {
    seedQueries({ status: { available: true, reason: null, resetOn: null }, aiOn: true });
    const notebooks = [
      makeNotebook({ id: NB_ORG_ID, name: 'Sổ chung Dự án' }),
      makeNotebook({ id: NB_PRIVATE_ID, name: 'Sổ riêng tư', visibility: 'private' }),
    ];

    const container = await mountNode(
      'vi',
      <NoteTranscriptDialog
        open={true}
        onOpenChange={() => undefined}
        slug="demo"
        notebooks={notebooks}
      />,
    );

    const textarea = container.querySelector('[data-testid="note-transcript-textarea"]')!;
    await act(async () => {
      setInputValue(
        textarea,
        'WEBVTT\n\n00:00:01.000 --> 00:00:04.000\n<v Minh>Chốt kế hoạch ra mắt.\n\n00:00:05.000 --> 00:00:09.000\n<v Lan>Minh sẽ gửi báo giá trước 2026-12-20.',
      );
    });

    const surface = container.querySelector('[data-testid="note-transcript-proposal-surface"]')!;
    expect(surface.getAttribute('data-source')).toBe('deterministic');
    const titleInput = container.querySelector('[data-testid="note-transcript-title-input"]') as FakeDomNode;
    const summaryInput = container.querySelector('[data-testid="note-transcript-summary-input"]') as FakeDomNode;
    expect(container.querySelector('[data-testid="note-transcript-action-title-0"]')?.value).toContain(
      'Minh sẽ gửi báo giá',
    );

    // User manually customizes title & summary.
    await act(async () => {
      setInputValue(titleInput, 'Tiêu đề do anh Minh tự sửa');
      setInputValue(summaryInput, 'Tóm tắt giữ nguyên không được ghi đè.');
    });

    // @Vy returns deterministic fallback ('budget'): MUST preserve user edits!
    testState.proposeSpy.mockResolvedValueOnce({
      source: 'deterministic',
      fallbackReason: 'budget',
      proposal: {
        detectedFormat: 'vtt',
        title: 'Biên bản mặc định ghi đè',
        summary: 'Tóm tắt mặc định không mong muốn',
        bullets: [],
        decisions: [],
        speakers: ['Minh'],
        actionItems: [],
      },
    });

    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-transcript-refine-btn"]'));
      await flushMicrotasks();
    });

    expect(titleInput.value).toBe('Tiêu đề do anh Minh tự sửa');
    expect(summaryInput.value).toBe('Tóm tắt giữ nguyên không được ghi đè.');
    expect(surface.getAttribute('data-source')).toBe('deterministic');
    expect(container.querySelector('[data-testid="note-transcript-fallback-banner"]')?.textContent).toContain(
      'Ngân sách AI',
    );

    // Now @Vy succeeds with AI proposal -> populates ProposalSurface cleanly.
    testState.proposeSpy.mockResolvedValueOnce({
      source: 'ai',
      fallbackReason: null,
      proposal: {
        detectedFormat: 'vtt',
        title: 'Họp ra mắt sản phẩm Q4 (@Vy)',
        summary: 'Thống nhất lịch ra mắt và phân công báo giá.',
        bullets: ['Xác nhận mục tiêu Q4'],
        decisions: ['Chốt ngày phát hành'],
        speakers: ['Minh', 'Lan'],
        actionItems: [{ title: 'Gửi báo giá chính thức', speaker: 'Minh', dueOn: '2026-12-20' }],
      },
    });

    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-transcript-refine-btn"]'));
      await flushMicrotasks();
    });

    expect(surface.getAttribute('data-source')).toBe('ai');
    expect(titleInput.value).toBe('Họp ra mắt sản phẩm Q4 (@Vy)');
    expect(container.querySelector('[data-testid="proposal-source-tag"]')?.getAttribute('data-source-tag')).toBe('ai');

    // Re-running @Vy when it falls back to deterministic MUST preserve AI edits AND tainted ('ai') provenance!
    testState.proposeSpy.mockResolvedValueOnce({
      source: 'deterministic',
      fallbackReason: 'budget',
      proposal: {
        detectedFormat: 'vtt',
        title: 'Biên bản rơi về mặc định',
        summary: 'Không được ghi đè đề xuất AI trước đó',
        bullets: [],
        decisions: [],
        speakers: ['Minh', 'Lan'],
        actionItems: [],
      },
    });

    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-transcript-refine-btn"]'));
      await flushMicrotasks();
    });

    expect(surface.getAttribute('data-source')).toBe('ai');
    expect(titleInput.value).toBe('Họp ra mắt sản phẩm Q4 (@Vy)');
    expect(container.querySelector('[data-testid="note-transcript-fallback-banner"]')?.textContent).toContain(
      'Ngân sách AI',
    );

    // Confirming Save still records tainted: true from the @Vy-generated content even after subsequent fallback,
    // and retries of notes.todos.acceptSuggestions reuse the exact same idempotencyKey after network loss.
    testState.noteCreateSpy.mockResolvedValueOnce({ noteId: NOTE_CREATED_ID, revision: 1 });
    testState.todoAcceptSpy
      .mockRejectedValueOnce(new Error('Network blip'))
      .mockResolvedValueOnce({
        noteId: NOTE_CREATED_ID,
        created: 1,
        todoIds: ['99999999-9999-4999-8999-999999999999'],
      });
    await act(async () => {
      container.querySelector('form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushMicrotasks();
    });
    expect(testState.noteCreateSpy).toHaveBeenCalledTimes(1);
    expect(testState.noteCreateSpy.mock.calls[0]![0]).toMatchObject({
      tainted: true,
      title: 'Họp ra mắt sản phẩm Q4 (@Vy)',
      idempotencyKey: expect.any(String),
    });
    expect(testState.todoAcceptSpy).toHaveBeenCalledTimes(1);
    const acceptKey1 = testState.todoAcceptSpy.mock.calls[0]![0].idempotencyKey;
    expect(typeof acceptKey1).toBe('string');

    await act(async () => {
      container.querySelector('form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushMicrotasks();
    });
    expect(testState.noteCreateSpy).toHaveBeenCalledTimes(1);
    expect(testState.todoAcceptSpy).toHaveBeenCalledTimes(2);
    expect(testState.todoAcceptSpy.mock.calls[1]![0].idempotencyKey).toBe(acceptKey1);
  });

  it('refreshes stale noteRevision via notes.get when retrying acceptSuggestions after partial failure', async () => {
    seedQueries({ status: { available: true, reason: null, resetOn: null }, aiOn: true });
    const onCreated = vi.fn();

    const container = await mountNode(
      'vi',
      <NoteTranscriptDialog
        open={true}
        onOpenChange={() => undefined}
        slug="demo"
        notebooks={[]}
        onCreated={onCreated}
      />,
    );

    const textarea = container.querySelector('[data-testid="note-transcript-textarea"]')!;
    await act(async () => {
      setInputValue(textarea, 'Lan: Cần gửi báo cáo tuần trước 2026-12-23.');
    });

    testState.proposeSpy.mockResolvedValueOnce({
      source: 'ai',
      fallbackReason: null,
      proposal: {
        detectedFormat: 'txt',
        title: 'Họp tuần (@Vy)',
        summary: 'Tổng kết công việc tuần.',
        bullets: ['Chuẩn bị báo cáo'],
        decisions: [],
        speakers: ['Lan'],
        actionItems: [{ title: 'Gửi báo cáo tuần', speaker: 'Lan', dueOn: '2026-12-23' }],
      },
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-transcript-refine-btn"]'));
      await flushMicrotasks();
    });

    testState.noteCreateSpy.mockResolvedValueOnce({ noteId: NOTE_CREATED_ID, revision: 1 });
    testState.todoAcceptSpy
      .mockRejectedValueOnce(new Error('NOTE_REVISION_CONFLICT'))
      .mockResolvedValueOnce({
        noteId: NOTE_CREATED_ID,
        created: 1,
        todoIds: ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'],
      });
    testState.noteGetSpy.mockResolvedValueOnce({ id: NOTE_CREATED_ID, revision: 2 });

    await act(async () => {
      container.querySelector('form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushMicrotasks();
    });
    expect(testState.todoAcceptSpy).toHaveBeenCalledTimes(1);
    expect(testState.todoAcceptSpy.mock.calls[0]![0]).toMatchObject({ noteRevision: 1 });
    const staleKey = testState.todoAcceptSpy.mock.calls[0]![0].idempotencyKey;

    await act(async () => {
      container.querySelector('form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushMicrotasks();
    });
    expect(testState.noteGetSpy).toHaveBeenCalledWith({ noteId: NOTE_CREATED_ID });
    expect(testState.todoAcceptSpy).toHaveBeenCalledTimes(2);
    expect(testState.todoAcceptSpy.mock.calls[1]![0]).toMatchObject({ noteRevision: 2 });
    expect(testState.todoAcceptSpy.mock.calls[1]![0].idempotencyKey).not.toBe(staleKey);
    expect(onCreated).toHaveBeenCalledTimes(1);
  });

  it('reuses stable idempotencyKey for notes.create and notes.todos.create across dropped-response retries', async () => {
    seedQueries({ status: { available: false, reason: 'off', resetOn: null }, aiOn: false });
    const onCreated = vi.fn();

    const container = await mountNode(
      'vi',
      <NoteTranscriptDialog
        open={true}
        onOpenChange={() => undefined}
        slug="demo"
        notebooks={[]}
        onCreated={onCreated}
      />,
    );

    const textarea = container.querySelector('[data-testid="note-transcript-textarea"]')!;
    await act(async () => {
      setInputValue(textarea, 'Lan: Cần kiểm tra tồn kho trước 2026-12-23.');
    });

    // Simulate dropped network response on notes.create first, then success + dropped response on notes.todos.create!
    testState.noteCreateSpy
      .mockRejectedValueOnce(new Error('Dropped response'))
      .mockResolvedValueOnce({ noteId: NOTE_CREATED_ID, revision: 1 });
    testState.todoCreateSpy
      .mockRejectedValueOnce(new Error('Dropped todo response'))
      .mockResolvedValueOnce({ todoId: '77777777-7777-4777-8777-777777777771', revision: 1 });

    // Submit 1: notes.create rejects before createdNoteRef is stored.
    await act(async () => {
      container.querySelector('form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushMicrotasks();
    });
    expect(testState.noteCreateSpy).toHaveBeenCalledTimes(1);
    const noteKey1 = testState.noteCreateSpy.mock.calls[0]![0].idempotencyKey;
    expect(typeof noteKey1).toBe('string');

    // Submit 2: notes.create retries with identical idempotencyKey and succeeds; todo.create rejects.
    await act(async () => {
      container.querySelector('form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushMicrotasks();
    });
    expect(testState.noteCreateSpy).toHaveBeenCalledTimes(2);
    expect(testState.noteCreateSpy.mock.calls[1]![0].idempotencyKey).toBe(noteKey1);
    expect(testState.todoCreateSpy).toHaveBeenCalledTimes(1);
    const todoKey1 = testState.todoCreateSpy.mock.calls[0]![0].idempotencyKey;
    expect(typeof todoKey1).toBe('string');

    // Submit 3: skips notes.create and retries notes.todos.create with identical idempotencyKey.
    await act(async () => {
      container.querySelector('form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushMicrotasks();
    });
    expect(testState.noteCreateSpy).toHaveBeenCalledTimes(2);
    expect(testState.todoCreateSpy).toHaveBeenCalledTimes(2);
    expect(testState.todoCreateSpy.mock.calls[1]![0].idempotencyKey).toBe(todoKey1);
    expect(onCreated).toHaveBeenCalledTimes(1);
  });

  it('links @Vy accepted personal to-dos to the selected project when taskTarget is todo', async () => {
    seedQueries({ status: { available: true, reason: null, resetOn: null }, aiOn: true });
    const onCreated = vi.fn();

    const container = await mountNode(
      'vi',
      <NoteTranscriptDialog
        open={true}
        onOpenChange={() => undefined}
        slug="demo"
        notebooks={[]}
        onCreated={onCreated}
      />,
    );

    const textarea = container.querySelector('[data-testid="note-transcript-textarea"]')!;
    await act(async () => {
      setInputValue(textarea, 'Lan: Sẽ gửi báo cáo tài chính trước 2026-12-24.');
    });

    testState.proposeSpy.mockResolvedValueOnce({
      source: 'ai',
      fallbackReason: null,
      proposal: {
        detectedFormat: 'txt',
        title: 'Họp tài chính (@Vy)',
        summary: 'Theo dõi báo cáo tài chính.',
        bullets: ['Chuẩn bị báo cáo'],
        decisions: [],
        speakers: ['Lan'],
        actionItems: [{ title: 'Gửi báo cáo tài chính', speaker: 'Lan', dueOn: '2026-12-24' }],
      },
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-transcript-refine-btn"]'));
      await flushMicrotasks();
    });

    // Select Project A then switch taskTarget back to personal to-dos ('todo').
    const projectSelect = container.querySelector('[data-testid="note-transcript-project-select"]')!;
    await act(async () => {
      setSelectValue(projectSelect, PROJECT_A_ID);
    });
    const taskTargetSelect = container.querySelector('[data-testid="note-transcript-task-target-select"]')!;
    await act(async () => {
      setSelectValue(taskTargetSelect, 'todo');
    });

    testState.noteCreateSpy.mockResolvedValueOnce({ noteId: NOTE_CREATED_ID, revision: 1 });
    testState.todoAcceptSpy.mockResolvedValueOnce({
      noteId: NOTE_CREATED_ID,
      created: 1,
      todoIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
    });
    await act(async () => {
      container.querySelector('form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushMicrotasks();
    });

    expect(testState.todoAcceptSpy).toHaveBeenCalledTimes(1);
    expect(testState.todoAcceptSpy.mock.calls[0]![0]).toMatchObject({
      noteId: NOTE_CREATED_ID,
      link: { targetType: 'projects.project', targetId: PROJECT_A_ID },
    });
    expect(onCreated).toHaveBeenCalledTimes(1);
  });

  it('auto-routes Project Notebook defaults, enforces org-note/private-notebook constraint, and handles partial-error retry cleanly', async () => {
    seedQueries({ status: { available: false, reason: 'off', resetOn: null }, aiOn: false });
    setProjectDefaultNotebook('demo', PROJECT_A_ID, NB_ORG_ID);
    const notebooks = [
      makeNotebook({ id: NB_ORG_ID, name: 'Sổ chung Dự án' }),
      makeNotebook({ id: NB_PRIVATE_ID, name: 'Sổ riêng tư', visibility: 'private' }),
    ];

    const onCreated = vi.fn();
    const onOpenChange = vi.fn();

    const container = await mountNode(
      'vi',
      <NoteTranscriptDialog
        open={true}
        onOpenChange={onOpenChange}
        slug="demo"
        notebooks={notebooks}
        onCreated={onCreated}
      />,
    );

    const textarea = container.querySelector('[data-testid="note-transcript-textarea"]')!;
    await act(async () => {
      setInputValue(textarea, 'Minh: Lan sẽ kiểm thử luồng nhập bản ghi trước 2026-12-21.');
    });

    // Picking private notebook then switching visibility to org clears incompatible private notebook automatically.
    const nbSelect = container.querySelector('[data-testid="note-transcript-notebook-select"]')!;
    const visSelect = container.querySelector('[data-testid="note-transcript-visibility-select"]')!;
    await act(async () => {
      setSelectValue(nbSelect, NB_PRIVATE_ID);
    });
    expect(nbSelect.value).toBe(NB_PRIVATE_ID);

    await act(async () => {
      setSelectValue(visSelect, 'org');
    });
    expect(nbSelect.value).toBe('');

    // Selecting Project A auto-selects its saved default notebook NB_ORG_ID!
    const projectSelect = container.querySelector('[data-testid="note-transcript-project-select"]')!;
    await act(async () => {
      setSelectValue(projectSelect, PROJECT_A_ID);
    });
    expect(nbSelect.options.find((o) => o.value === NB_ORG_ID)?.selected).toBe(true);

    // Simulate partial error: note creation succeeds, project task fails first time -> retry skips duplicate note creation!
    testState.noteCreateSpy.mockResolvedValueOnce({ noteId: NOTE_CREATED_ID, revision: 1 });
    testState.projectCreateTaskSpy
      .mockRejectedValueOnce(new Error('Network blip'))
      .mockResolvedValueOnce({ projectId: PROJECT_A_ID, taskId: '77777777-7777-4777-8777-777777777777' });
    testState.noteLinkAddSpy.mockResolvedValue({ noteId: NOTE_CREATED_ID, linkId: '88888888-8888-4888-8888-888888888888' });

    await act(async () => {
      container.querySelector('form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushMicrotasks();
    });

    expect(testState.noteCreateSpy).toHaveBeenCalledTimes(1);
    expect(testState.noteCreateSpy.mock.calls[0]![0]).toMatchObject({ notebookId: NB_ORG_ID });
    expect(container.querySelector('[data-testid="note-transcript-partial-alert"]')).not.toBeNull();
    expect(onCreated).not.toHaveBeenCalled();

    // Already-saved Note & destination controls stay locked while action item retry remains available.
    expect((container.querySelector('[data-testid="note-transcript-title-input"]') as FakeDomNode).disabled).toBe(true);
    expect((container.querySelector('[data-testid="note-transcript-visibility-select"]') as FakeDomNode).disabled).toBe(
      true,
    );
    expect((container.querySelector('[data-testid="note-transcript-notebook-select"]') as FakeDomNode).disabled).toBe(
      true,
    );
    expect((container.querySelector('[data-testid="note-transcript-project-select"]') as FakeDomNode).disabled).toBe(
      true,
    );
    expect((container.querySelector('[data-testid="note-transcript-textarea"]') as FakeDomNode).disabled).toBe(true);

    // Retry submit -> MUST reuse createdNoteRef (notes.create still called only once!) and finish task creation.
    await act(async () => {
      container.querySelector('form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushMicrotasks();
    });

    expect(testState.noteCreateSpy).toHaveBeenCalledTimes(1);
    expect(testState.projectCreateTaskSpy).toHaveBeenCalledTimes(2);
    expect(onCreated).toHaveBeenCalledTimes(1);
    expect(onCreated.mock.calls[0]![0]).toMatchObject({
      noteId: NOTE_CREATED_ID,
      notebookId: NB_ORG_ID,
      projectId: PROJECT_A_ID,
      taskTarget: 'project',
      createdCount: 1,
    });
  });

  it('guards cache invalidation & callbacks against org switch or cache epoch bump mid-save', async () => {
    seedQueries({ status: { available: false, reason: 'off', resetOn: null }, aiOn: false });
    const onCreated = vi.fn();

    let resolveCreate!: (val: { noteId: string; revision: number }) => void;
    testState.noteCreateSpy.mockImplementationOnce(
      () =>
        new Promise<{ noteId: string; revision: number }>((resolve) => {
          resolveCreate = resolve;
        }),
    );

    const container = await mountNode(
      'vi',
      <NoteTranscriptDialog
        open={true}
        onOpenChange={() => undefined}
        slug="demo"
        notebooks={[]}
        onCreated={onCreated}
      />,
    );

    const textarea = container.querySelector('[data-testid="note-transcript-textarea"]')!;
    await act(async () => {
      setInputValue(textarea, 'Minh: Thảo luận nội bộ không cần đầu việc.');
    });

    await act(async () => {
      container.querySelector('form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushMicrotasks();
    });

    // Simulate org switch + epoch bump before server resolves.
    testState.liveOrgSlug = 'other-org';
    bumpCacheEpoch(testState.client);

    await act(async () => {
      resolveCreate({ noteId: NOTE_CREATED_ID, revision: 1 });
      await flushMicrotasks();
    });

    expect(onCreated).not.toHaveBeenCalled();
    expect(testState.invalidateSpy).not.toHaveBeenCalled();
    expect(testState.toastSpy).not.toHaveBeenCalled();
  });

  it('persists org-scoped meeting & project notebook prefs cleanly and validates EN/VI copy parity', () => {
    setDefaultMeetingNotebookPref('org-a', NB_ORG_ID);
    expect(getDefaultMeetingNotebookPref('org-a')).toBe(NB_ORG_ID);
    expect(getDefaultMeetingNotebookPref('org-b')).toBeNull();
    setDefaultMeetingNotebookPref('org-a', null);
    expect(getDefaultMeetingNotebookPref('org-a')).toBeNull();

    setProjectDefaultNotebook('org-a', PROJECT_A_ID, NB_ORG_ID);
    expect(getProjectDefaultNotebook('org-a', PROJECT_A_ID)).toBe(NB_ORG_ID);
    expect(getProjectDefaultNotebook('org-b', PROJECT_A_ID)).toBeNull();

    const flatten = (obj: Record<string, unknown>, prefix = ''): Record<string, string> => {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(obj)) {
        const key = prefix ? `${prefix}.${k}` : k;
        if (typeof v === 'string') out[key] = v;
        else if (v && typeof v === 'object') Object.assign(out, flatten(v as Record<string, unknown>, key));
      }
      return out;
    };

    const viMap = flatten(viMessages.notes.transcriptImport as unknown as Record<string, unknown>);
    const enMap = flatten(en.notes.transcriptImport as unknown as Record<string, unknown>);
    expect(Object.keys(viMap).sort()).toEqual(Object.keys(enMap).sort());
    for (const [k, text] of Object.entries(viMap)) {
      expect(text.length, `vi key ${k} exceeds 140 chars`).toBeLessThanOrEqual(140);
      expect(text).not.toContain('\u2014');
      expect(text).not.toMatch(/\bVy\b|trợ lý|assistant/i);
    }
    for (const [k, text] of Object.entries(enMap)) {
      expect(text, `en key ${k} clean`).not.toContain('\u2014');
      expect(text).not.toMatch(/\bVy\b|trợ lý|assistant/i);
    }
  });
});
