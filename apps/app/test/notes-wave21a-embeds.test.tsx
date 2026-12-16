// SPDX-License-Identifier: AGPL-3.0-only
// Wave 21A Slice 3 (#9090, Refs #9087): unit, SSR, and DOM tests for Live Task & Project embed cards,
// /task & /project slash commands, searchable embed picker, quick status toggle, Print support, and public-note redaction.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TIME_ZONE,
  MODULE_SCREENS,
  NOTE_EMBED_MAX_IDS,
  type Note,
  type NoteEmbeddedProject,
  type NoteEmbeddedTask,
  type NoteSummary,
  type NotebooksResponse,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { Markdown, parseBlocks } from '../src/lib/markdown.tsx';
import {
  NOTE_SLASH_COMMANDS,
  applySlashCommand,
  filterSlashCommands,
  insertNoteEmbedToken,
  type NoteSlashCommandItem,
} from '../src/lib/note-editor-commands.ts';
import { cleanNoteLineText, extractNoteEmbedIds, type NotesSearch } from '../src/lib/notes.ts';
import { clearPendingNotesNav } from '../src/lib/notes-nav-prefs.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const TASK_ID = '11111111-1111-4111-8111-111111111111';
const TASK_2_ID = '22222222-2222-4222-8222-222222222222';
const PROJECT_ID = '33333333-3333-4333-8333-333333333333';
const NOTE_ID = '44444444-4444-4444-8444-444444444444';

const testState = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  search: {} as NotesSearch,
  pathname: '/demo/notes',
  searchStr: '',
  projectsInstalled: true,
  setStatusSpy: vi.fn(async (_input: { id: string; status: string; idempotencyKey: string }) => ({
    taskId: _input.id,
    status: _input.status,
  })),
  invalidateSpy: vi.fn(async () => undefined),
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({
    modules: testState.projectsInstalled
      ? Object.keys(MODULE_SCREENS)
      : Object.keys(MODULE_SCREENS).filter((m) => m !== 'projects'),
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

vi.mock('../src/lib/notes-nav-prefs.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/notes-nav-prefs.ts')>();
  const { useState } = await import('react');
  return {
    ...actual,
    useNotesFocusMode: () => {
      const [val, setVal] = useState(false);
      return [val, setVal] as const;
    },
    useNotesInspectorOpen: () => {
      const [val, setVal] = useState(false);
      return [val, setVal] as const;
    },
    useNotesSidebarExpanded: () => {
      const [val, setVal] = useState(true);
      return [val, setVal] as const;
    },
  };
});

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
        if (prop === 'mutationOptions') {
          return () => ({ mutationFn: () => Promise.resolve({}) });
        }
        if (prop === 'call') {
          return () => Promise.resolve({});
        }
        if (path.join('.') === 'tasks' && prop === 'setStatus') {
          return (input: { id: string; status: string; idempotencyKey: string }) => testState.setStatusSpy(input);
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    clientForOrg: () => node([]),
    queryClient: testState.client,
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
      search,
      children,
      ...rest
    }: {
      to: string;
      params?: Record<string, string>;
      search?: Record<string, string>;
      children?: ReactNode;
    } & Record<string, unknown>) => {
      const qs = search ? `?${new URLSearchParams(search).toString()}` : '';
      const href = `${to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? '')}${qs}`;
      return createElement('a', { href, ...rest }, children);
    },
    useParams: () => ({ slug: 'demo' }),
    useSearch: () => testState.search,
    useLocation: () => ({ pathname: testState.pathname, searchStr: testState.searchStr }),
    useNavigate: () => () => Promise.resolve(),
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
    DialogTrigger: ({
      render,
      children,
      ...rest
    }: {
      render?: ReactElement<Record<string, unknown>>;
      children?: ReactNode;
    } & Record<string, unknown>) => {
      const { setOpen } = React.useContext(DialogCtx);
      if (render && React.isValidElement(render)) {
        return React.cloneElement(
          render,
          { ...rest, onClick: () => setOpen(true) },
          children ?? (render.props.children as ReactNode),
        );
      }
      return React.createElement('button', { type: 'button', ...rest, onClick: () => setOpen(true) }, children);
    },
    DialogClose: ({
      render,
      children,
      onClick,
      ...rest
    }: {
      render?: ReactElement<Record<string, unknown>>;
      children?: ReactNode;
      onClick?: (e: MouseEvent) => void;
    } & Record<string, unknown>) => {
      const { setOpen } = React.useContext(DialogCtx);
      const handleClick = (e: MouseEvent) => {
        onClick?.(e);
        setOpen(false);
      };
      if (render && React.isValidElement(render)) {
        return React.cloneElement(
          render,
          { ...rest, onClick: handleClick },
          children ?? (render.props.children as ReactNode),
        );
      }
      return React.createElement('button', { type: 'button', ...rest, onClick: handleClick }, children);
    },
    DialogOverlay: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
      React.createElement('div', rest, children),
    DialogPortal: ({ children }: { children?: ReactNode }) => children,
    DialogContent: ({
      children,
      closeLabel,
      variant: _variant,
      finalFocus: _finalFocus,
      initialFocus: _initialFocus,
      ...rest
    }: {
      children?: ReactNode;
      closeLabel?: string;
      variant?: string;
      finalFocus?: unknown;
      initialFocus?: unknown;
    } & Record<string, unknown>) => {
      const { open } = React.useContext(DialogCtx);
      if (!open) return null;
      return (
        <div role="dialog" data-mock-dialog data-close-label={closeLabel} {...rest}>
          {children}
        </div>
      );
    },
    DialogDescription: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
      <p {...rest}>{children}</p>
    ),
    DialogFooter: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
      <div {...rest}>{children}</div>
    ),
    DialogHeader: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
      <div {...rest}>{children}</div>
    ),
    DialogTitle: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
      <h2 {...rest}>{children}</h2>
    ),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  NoteTaskEmbedCard,
  NoteProjectEmbedCard,
  NoteUnavailableEmbedCard,
  NotePublicRedactedEmbedCard,
} = await import('../src/components/notes/note-embed-cards.tsx');
const { NoteEmbedPickerDialog } = await import('../src/components/notes/note-embed-picker.tsx');
const { NotePrintDialog } = await import('../src/components/note-print-dialog.tsx');
const { PublicNoteView } = await import('../src/routes/public-note.tsx');
const { NotesPage } = await import('../src/routes/notes.tsx');

const domHarness = createScopedDomHarness(() => {
  testState.client.clear();
  clearPendingNotesNav();
  testState.search = {};
  testState.projectsInstalled = true;
  testState.setStatusSpy.mockClear();
  testState.invalidateSpy.mockClear();
});

afterEach(async () => {
  await domHarness.teardownScopedDom();
});

function renderWithIntl(locale: 'vi' | 'en', node: ReactNode): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.client}>
      <IntlProvider locale={locale} timeZone={DEFAULT_TIME_ZONE} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

async function mountNode(locale: 'vi' | 'en', element: ReactNode): Promise<FakeDomNode> {
  const body = domHarness.installScopedDom();
  const container = new FakeDomNode(1, 'div');
  body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  domHarness.setMountedRoot(root);
  await act(async () => {
    root.render(
      <QueryClientProvider client={testState.client}>
        <IntlProvider locale={locale} timeZone={DEFAULT_TIME_ZONE} messages={catalog(locale)}>
          {element}
        </IntlProvider>
      </QueryClientProvider>,
    );
  });
  return container;
}

function makeTask(overrides: Partial<NoteEmbeddedTask> = {}): NoteEmbeddedTask {
  return {
    id: TASK_ID,
    title: 'Hoàn thiện báo giá khách hàng',
    status: 'in_progress',
    due: '2026-12-20T09:00:00.000Z',
    priority: 'high',
    taskKey: 'LUDY-42',
    assigneeName: 'Nguyễn Lan',
    projectId: PROJECT_ID,
    projectName: 'Dự án Triển khai Q4',
    canEditStatus: true,
    ...overrides,
  };
}

function makeProject(overrides: Partial<NoteEmbeddedProject> = {}): NoteEmbeddedProject {
  return {
    id: PROJECT_ID,
    name: 'Dự án Triển khai Q4',
    status: 'active',
    healthStatus: 'on_track',
    targetOn: '2026-12-31',
    openTaskCount: 3,
    doneTaskCount: 2,
    totalTaskCount: 5,
    previewTasks: [
      { id: TASK_ID, title: 'Hoàn thiện báo giá khách hàng', status: 'in_progress', priority: 'high', due: null },
      { id: TASK_2_ID, title: 'Chốt hợp đồng pilot', status: 'todo', priority: 'medium', due: '2026-12-22T00:00:00.000Z' },
    ],
    ...overrides,
  };
}

describe('Wave 21A Slice 3 (#9090): embed parsing, linear cleaning, cards, pickers, print, and public redaction', () => {
  it('extracts standalone task & project embed UUIDs while ignoring fenced code, inline backticks, and prose, capped at 50', () => {
    const body = [
      '# Kế hoạch',
      `  {{task:${TASK_ID.toUpperCase()}}}  `,
      `{{task:${TASK_ID}}}`,
      `{{project:${PROJECT_ID}}}`,
      `Inline text {{task:${TASK_2_ID}}} should stay inline`,
      `\`{{task:${TASK_2_ID}}}\``,
      '```markdown',
      `{{task:${TASK_2_ID}}}`,
      `{{project:55555555-5555-4555-8555-555555555555}}`,
      '```',
      '~~~',
      `{{task:${TASK_2_ID}}}`,
      '~~~',
    ].join('\n');

    expect(extractNoteEmbedIds(body)).toEqual({
      taskIds: [TASK_ID],
      projectIds: [PROJECT_ID],
    });

    const overLimitLines: string[] = [];
    for (let i = 1; i <= 55; i++) {
      const hex = String(i).padStart(12, '0');
      overLimitLines.push(`{{task:11111111-1111-4111-8111-${hex}}}`);
      overLimitLines.push(`{{project:22222222-2222-4222-8222-${hex}}}`);
    }
    const capped = extractNoteEmbedIds(overLimitLines.join('\n'));
    expect(capped.taskIds).toHaveLength(NOTE_EMBED_MAX_IDS);
    expect(capped.projectIds).toHaveLength(NOTE_EMBED_MAX_IDS);
  });

  it('parses standalone embed blocks without <p><div> nesting and strips tokens cleanly in cleanNoteLineText', () => {
    const md = [
      'Đoạn mở đầu',
      `{{task:${TASK_ID}}}`,
      `{{project:${PROJECT_ID}}}`,
      `\`{{task:${TASK_2_ID}}}\``,
      '```',
      `{{task:${TASK_2_ID}}}`,
      '```',
      '<script>alert(1)</script>',
    ].join('\n');

    const blocks = parseBlocks(md);
    expect(blocks.map((b) => b.kind)).toEqual(['paragraph', 'embed', 'embed', 'paragraph', 'code', 'paragraph']);
    expect(blocks[1]).toEqual({ kind: 'embed', embedType: 'task', id: TASK_ID });
    expect(blocks[2]).toEqual({ kind: 'embed', embedType: 'project', id: PROJECT_ID });

    // Default Markdown fallback when renderEmbed is omitted leaks zero UUIDs and zero internal links.
    const defaultHtml = renderToStaticMarkup(<Markdown text={md} />);
    expect(defaultHtml).toContain('data-testid="note-embed-fallback"');
    expect(defaultHtml).not.toContain(TASK_ID);
    expect(defaultHtml).not.toContain(PROJECT_ID);
    expect(defaultHtml).not.toContain('<script>');
    expect(defaultHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');

    expect(cleanNoteLineText(`{{task:${TASK_ID}}}`)).toBe('');
    expect(cleanNoteLineText(`## Tổng kết {{project:${PROJECT_ID}}}`)).toBe('Tổng kết');
    expect(cleanNoteLineText(`- [ ] Kiểm tra {{task:${TASK_ID}}} hôm nay`)).toBe('Kiểm tra hôm nay');
    expect(cleanNoteLineText('Giữ nguyên {{not-a-uuid}}')).toBe('Giữ nguyên {{not-a-uuid}}');
    expect(cleanNoteLineText(`Giữ nguyên {{task:${TASK_ID} không đóng`)).toBe(`Giữ nguyên {{task:${TASK_ID} không đóng`);
  });

  it('renders NoteTaskEmbedCard with metadata, quick status toggle, and read-only/print fallbacks', async () => {
    const task = makeTask();
    const ssrVi = renderWithIntl('vi', <NoteTaskEmbedCard slug="demo" task={task} />);
    expect(ssrVi).toContain(`data-testid="note-embed-task-${TASK_ID}"`);
    expect(ssrVi).toContain('LUDY-42');
    expect(ssrVi).toContain('Hoàn thiện báo giá khách hàng');
    expect(ssrVi).toContain(`href="/demo/tasks/${TASK_ID}"`);
    expect(ssrVi).toContain(`href="/demo/projects/${PROJECT_ID}"`);
    expect(ssrVi).toContain('Dự án Triển khai Q4');
    expect(ssrVi).toContain('Nguyễn Lan');
    expect(ssrVi).toContain('Cao');
    expect(ssrVi).toContain('date:2026-12-20');
    expect(ssrVi).toContain(`data-testid="note-embed-task-toggle-${TASK_ID}"`);
    expect(ssrVi).toContain(`data-testid="note-embed-task-status-select-${TASK_ID}"`);
    expect(ssrVi).toContain('max-md:min-h-11');
    expect(ssrVi).not.toContain(' title="');

    // Read-only (canEditStatus: false) renders static badge and zero interactive controls.
    const readOnlyHtml = renderWithIntl(
      'en',
      <NoteTaskEmbedCard slug="demo" task={makeTask({ canEditStatus: false })} />,
    );
    expect(readOnlyHtml).toContain(`data-testid="note-embed-task-status-badge-${TASK_ID}"`);
    expect(readOnlyHtml).not.toContain(`data-testid="note-embed-task-toggle-${TASK_ID}"`);
    expect(readOnlyHtml).not.toContain(`data-testid="note-embed-task-status-select-${TASK_ID}"`);

    // Print / static non-interactive mode renders zero buttons, selects, or links.
    const printHtml = renderWithIntl(
      'vi',
      <NoteTaskEmbedCard slug="demo" task={task} interactive={false} />,
    );
    expect(printHtml).toContain('Hoàn thiện báo giá khách hàng');
    expect(printHtml).toContain('Dự án Triển khai Q4');
    expect(printHtml).not.toContain('<button');
    expect(printHtml).not.toContain('<select');
    expect(printHtml).not.toContain('<a ');

    // Clicking quick toggle triggers tasks.setStatus and invalidates queries.
    const container = await mountNode('vi', <NoteTaskEmbedCard slug="demo" task={task} />);
    const toggleBtn = container.querySelector(`[data-testid="note-embed-task-toggle-${TASK_ID}"]`);
    expect(toggleBtn).not.toBeNull();
    await act(async () => {
      toggleBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(testState.setStatusSpy).toHaveBeenCalledTimes(1);
    expect(testState.setStatusSpy.mock.calls[0]?.[0]).toMatchObject({ id: TASK_ID, status: 'done' });
    expect(testState.invalidateSpy).toHaveBeenCalled();
  });

  it('renders NoteProjectEmbedCard with progress bar and collapsible top-5 preview tasks', async () => {
    const project = makeProject();
    const ssrHtml = renderWithIntl('vi', <NoteProjectEmbedCard slug="demo" project={project} />);
    expect(ssrHtml).toContain(`data-testid="note-embed-project-${PROJECT_ID}"`);
    expect(ssrHtml).toContain('Dự án Triển khai Q4');
    expect(ssrHtml).toContain(`href="/demo/projects/${PROJECT_ID}"`);
    expect(ssrHtml).toContain('Đang chạy');
    expect(ssrHtml).toContain('Đúng tiến độ');
    expect(ssrHtml).toContain('2/5 việc (40%)');
    expect(ssrHtml).toContain('aria-valuenow="40"');
    expect(ssrHtml).toContain('date:2026-12-31');
    expect(ssrHtml).not.toContain(`data-testid="note-embed-project-preview-list-${PROJECT_ID}"`);

    const container = await mountNode('vi', <NoteProjectEmbedCard slug="demo" project={project} />);
    const expandBtn = container.querySelector(`[data-testid="note-embed-project-preview-toggle-${PROJECT_ID}"]`);
    expect(expandBtn).not.toBeNull();
    await act(async () => {
      expandBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    const list = container.querySelector(`[data-testid="note-embed-project-preview-list-${PROJECT_ID}"]`);
    expect(list).not.toBeNull();
    expect(list!.textContent).toContain('Hoàn thiện báo giá khách hàng');
    expect(list!.textContent).toContain('Chốt hợp đồng pilot');

    // Static print mode hides toggle and links cleanly.
    const staticHtml = renderWithIntl('en', <NoteProjectEmbedCard slug="demo" project={project} interactive={false} />);
    expect(staticHtml).toContain('2/5 tasks (40%)');
    expect(staticHtml).not.toContain('<button');
    expect(staticHtml).not.toContain('<a ');
  });

  it('renders uniform NoteUnavailableEmbedCard and strictly redacted NotePublicRedactedEmbedCard', () => {
    const unavailableVi = renderWithIntl('vi', <NoteUnavailableEmbedCard />);
    expect(unavailableVi).toContain('data-testid="note-embed-unavailable"');
    expect(unavailableVi).not.toContain('href=');
    expect(unavailableVi).not.toContain(TASK_ID);
    expect(unavailableVi).not.toContain(PROJECT_ID);

    const redactedVi = renderWithIntl('vi', <NotePublicRedactedEmbedCard />);
    expect(redactedVi).toContain('data-testid="note-embed-public-redacted"');
    expect(redactedVi).toContain('Mục nội bộ (ẩn trên liên kết công khai)');

    const redactedEn = renderWithIntl('en', <NotePublicRedactedEmbedCard />);
    expect(redactedEn).toContain('Internal item (hidden on public link)');

    // PublicNoteView never leaks UUIDs, internal links, or task/project titles.
    const publicHtml = renderWithIntl(
      'vi',
      <PublicNoteView
        state={{
          kind: 'ok',
          view: {
            requiresEmailOtp: false,
            org: 'Công ty ABC',
            title: 'Tài liệu đối tác',
            body: `Nội dung chính\n\n{{task:${TASK_ID}}}\n\n{{project:${PROJECT_ID}}}`,
            tags: ['public'],
            updatedAt: '2026-12-15T01:00:00.000Z',
            expiresAt: null,
          },
        }}
      />,
    );
    expect(publicHtml).toContain('data-testid="note-embed-public-redacted"');
    expect(publicHtml).toContain('Mục nội bộ (ẩn trên liên kết công khai)');
    expect(publicHtml).not.toContain(TASK_ID);
    expect(publicHtml).not.toContain(PROJECT_ID);
    expect(publicHtml).not.toContain('/tasks/');
    expect(publicHtml).not.toContain('/projects/');
  });

  it('supports /task & /project slash commands, insertNoteEmbedToken, searchable picker, and NotePrintDialog embeds', async () => {
    const items: NoteSlashCommandItem[] = NOTE_SLASH_COMMANDS.map((spec) => ({
      ...spec,
      label: viMessages.notes.slashMenu.commands[spec.id].label,
      description: viMessages.notes.slashMenu.commands[spec.id].description,
    }));

    expect(filterSlashCommands('task', items).map((c) => c.id)).toContain('embedTask');
    expect(filterSlashCommands('cong viec', items).map((c) => c.id)).toContain('embedTask');
    expect(filterSlashCommands('nhung viec', items).map((c) => c.id)).toContain('embedTask');
    expect(filterSlashCommands('project', items).map((c) => c.id)).toContain('embedProject');
    expect(filterSlashCommands('du an', items).map((c) => c.id)).toContain('embedProject');
    expect(filterSlashCommands('board', items).map((c) => c.id)).toContain('embedProject');

    expect(applySlashCommand('## A\n/task', 5, 10, 'embedTask')).toEqual({ value: '## A\n', caret: 5 });
    expect(insertNoteEmbedToken('## A\n', 5, 5, 'task', TASK_ID.toUpperCase())).toEqual({
      value: `## A\n\n{{task:${TASK_ID}}}\n`,
      caret: 5 + `\n{{task:${TASK_ID}}}\n`.length,
    });
    expect(insertNoteEmbedToken('## A\n', 5, 5, 'project', PROJECT_ID)).toEqual({
      value: `## A\n\n{{project:${PROJECT_ID}}}\n`,
      caret: 5 + `\n{{project:${PROJECT_ID}}}\n`.length,
    });

    // Seed tasks & projects in queryClient for NoteEmbedPickerDialog.
    testState.client.setQueryData(['tasks', 'list', {}], [
      {
        id: TASK_ID,
        title: 'Gửi hợp đồng khách hàng',
        kind: 'manual',
        status: 'todo',
        assigneePositionId: null,
        parentTaskId: null,
        source: 'manual',
        sourceRef: null,
        requestDepth: 0,
        tainted: false,
        createdByType: 'user',
        due: null,
        checklist: [],
        createdAt: '2026-12-15T01:00:00.000Z',
      },
    ]);
    testState.client.setQueryData(['projects', 'taskProjects', { taskIds: [TASK_ID] }], [
      { taskId: TASK_ID, project: { id: PROJECT_ID, name: 'Dự án Triển khai Q4' } },
    ]);
    testState.client.setQueryData(['projects', 'list', {}], {
      projects: [
        {
          id: PROJECT_ID,
          name: 'Dự án Triển khai Q4',
          status: 'active',
          visibility: 'org',
          ownerUserId: 'u-1',
          ownerName: 'Lan',
          description: null,
          memberCount: 2,
          openTaskCount: 1,
          doneTaskCount: 0,
          createdAt: '2026-12-15T01:00:00.000Z',
          updatedAt: '2026-12-15T01:00:00.000Z',
        },
      ],
      canWrite: true,
      truncated: false,
    });

    const onPick = vi.fn();
    const onOpenChange = vi.fn();
    const pickerContainer = await mountNode(
      'vi',
      <NoteEmbedPickerDialog open onOpenChange={onOpenChange} initialTab="task" projectsEnabled onPick={onPick} />,
    );
    const taskBtn = pickerContainer.querySelector(`[data-testid="note-embed-picker-item-${TASK_ID}"]`);
    expect(taskBtn).not.toBeNull();
    expect(taskBtn!.textContent).toContain('Gửi hợp đồng khách hàng');
    expect(taskBtn!.textContent).toContain('Dự án Triển khai Q4');
    await act(async () => {
      taskBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(onPick).toHaveBeenCalledWith('task', TASK_ID);
    expect(onOpenChange).toHaveBeenCalledWith(false);

    // NotePrintDialog renders static non-interactive embeds via renderEmbed.
    const printHtml = renderWithIntl(
      'vi',
      <NotePrintDialog
        open
        onOpenChange={() => undefined}
        title="Ghi chú in"
        body={`{{task:${TASK_ID}}}\n\n{{project:${PROJECT_ID}}}`}
        visibility="org"
        tags={[]}
        updatedAt="2026-12-15T01:00:00.000Z"
        renderEmbed={(embed) =>
          embed.embedType === 'task' ? (
            <NoteTaskEmbedCard slug="demo" task={makeTask()} interactive={false} />
          ) : (
            <NoteProjectEmbedCard slug="demo" project={makeProject()} interactive={false} />
          )
        }
      />,
    );
    expect(printHtml).toContain(`data-testid="note-embed-task-${TASK_ID}"`);
    expect(printHtml).toContain(`data-testid="note-embed-project-${PROJECT_ID}"`);
    expect(printHtml).not.toContain(`data-testid="note-embed-task-toggle-${TASK_ID}"`);

    // NotesPage exposes mobile-friendly embed trigger in Aa format bar and ... menu.
    const note: Note = {
      id: NOTE_ID,
      authorUserId: 'u-1',
      mine: true,
      notebookId: null,
      visibility: 'private',
      editableByOrg: false,
      tags: [],
      pinned: false,
      tainted: false,
      revision: 1,
      createdAt: '2026-12-15T01:00:00.000Z',
      updatedAt: '2026-12-15T01:00:00.000Z',
      archivedAt: null,
      deletedAt: null,
      title: 'Ghi chú nhúng',
      body: `{{task:${TASK_ID}}}`,
      links: [],
      attachments: [],
    };
    const notebooks: NotebooksResponse = { notebooks: [], allCount: 1, unfiledCount: 1 };
    const summary: NoteSummary = note;
    testState.client.setQueryData(['me', 'get', {}], {
      userId: 'u-1',
      email: 'owner@example.com',
      orgs: [{ orgId: 'org-1', slug: 'demo', name: 'Demo', role: 'owner' }],
    });
    testState.client.setQueryData(['notes', 'notebooks', 'list', {}], notebooks);
    testState.client.setQueryData(['notes', 'list', { view: 'mine' }], [summary]);
    testState.client.setQueryData(['notes', 'list', { view: 'shared' }], []);
    testState.client.setQueryData(['notes', 'get', { noteId: NOTE_ID }], note);
    testState.client.setQueryData(['notes', 'resolveEmbeds', { taskIds: [TASK_ID], projectIds: [] }], {
      tasks: { [TASK_ID]: makeTask() },
      projects: {},
    });
    testState.search = { list: 'mine', note: NOTE_ID };

    const pageContainer = await mountNode('vi', <NotesPage />);
    const toggleFormatBtn = pageContainer.querySelector('[data-testid="note-format-toggle"]');
    expect(toggleFormatBtn).not.toBeNull();
    await act(async () => {
      toggleFormatBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(pageContainer.querySelector('[data-testid="note-insert-embed-btn"]')).not.toBeNull();
  });

  it('maintains EN/VI parity, zero em dashes, and zero assistant/Vy leaks for new embed strings', () => {
    const flatten = (obj: Record<string, unknown>, prefix = ''): string[] =>
      Object.entries(obj)
        .flatMap(([k, v]) => {
          const next = prefix ? `${prefix}.${k}` : k;
          return v && typeof v === 'object' && !Array.isArray(v)
            ? flatten(v as Record<string, unknown>, next)
            : [next];
        })
        .sort();

    expect(flatten(viMessages.notes.embeds as unknown as Record<string, unknown>)).toEqual(
      flatten(en.notes.embeds as unknown as Record<string, unknown>),
    );
    expect(flatten(viMessages.publicNote as unknown as Record<string, unknown>)).toEqual(
      flatten(en.publicNote as unknown as Record<string, unknown>),
    );
    expect(Object.keys(viMessages.notes.slashMenu.commands).sort()).toEqual(
      Object.keys(en.notes.slashMenu.commands).sort(),
    );

    const payload = JSON.stringify([
      viMessages.notes.embeds,
      en.notes.embeds,
      viMessages.publicNote.embeddedItemHidden,
      en.publicNote.embeddedItemHidden,
      viMessages.notes.slashMenu.commands.embedTask,
      en.notes.slashMenu.commands.embedTask,
      viMessages.notes.slashMenu.commands.embedProject,
      en.notes.slashMenu.commands.embedProject,
    ]);
    expect(payload).not.toContain('\u2014');
    expect(payload.toLowerCase()).not.toContain('assistant');
    expect(payload.toLowerCase()).not.toContain('trợ lý');
    expect(payload).not.toMatch(/\bVy\b/);
  });
});
