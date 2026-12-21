// SPDX-License-Identifier: AGPL-3.0-only
// Wave 21A Slice 4 (#9091, Refs #9087): unit, SSR, and mounted DOM tests for
// 1-click Project Kickoff from Notes Dialog with @Vy ProposalSurface, AI-off deterministic preview,
// ADR-0037 private-to-org warning, milestone/task validation, idempotency, optional {{project:id}} embed, and entry triggers.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MODULE_SCREENS,
  NOTE_BODY_MAX,
  type Note,
  type NoteSummary,
  type NotebooksResponse,
  type ProjectKickoffConfirmResult,
  type ProjectKickoffFromNoteStatus,
  type ProjectKickoffProposeResult,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { taskDueFromDay } from '../src/lib/agents.ts';
import { browserTimeZone } from '../src/lib/my-work.ts';
import {
  NOTE_KICKOFF_LIMITS,
  buildClientNoteKickoffPreview,
  createKickoffIdempotencyKey,
  findDuplicateMilestoneIds,
  prependProjectEmbedToNoteBody,
  resolveKickoffIdempotencyKey,
  stripMarkdownSyntaxLinear,
} from '../src/lib/note-project-kickoff.ts';
import type { NotesSearch } from '../src/lib/notes.ts';
import { clearPendingNotesNav } from '../src/lib/notes-nav-prefs.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const NOTE_ID = '11111111-1111-4111-8111-111111111111';
const PROJECT_ID = '22222222-2222-4222-8222-222222222222';

const testState = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  search: {} as NotesSearch,
  pathname: '/demo/notes',
  searchStr: '',
  projectsInstalled: true,
  navigateSpy: vi.fn(async () => undefined),
  toastSpy: vi.fn(() => 1),
  invalidateSpy: vi.fn(async () => undefined),
  proposeSpy: vi.fn<
    (input: { noteId: string; language?: 'vi' | 'en' }) => Promise<ProjectKickoffProposeResult>
  >(),
  confirmSpy: vi.fn<(input: Record<string, unknown>) => Promise<ProjectKickoffConfirmResult>>(),
  noteUpdateSpy: vi.fn<(input: Record<string, unknown>) => Promise<{ noteId: string; revision: number }>>(),
  buildPreviewSpy: vi.fn(),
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

vi.mock('../src/lib/toast.ts', () => ({
  toast: (...args: unknown[]) => testState.toastSpy(...(args as [])),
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

vi.mock('../src/lib/note-project-kickoff.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/note-project-kickoff.ts')>();
  return {
    ...actual,
    buildClientNoteKickoffPreview: (...args: Parameters<typeof actual.buildClientNoteKickoffPreview>) => {
      testState.buildPreviewSpy(...args);
      return actual.buildClientNoteKickoffPreview(...args);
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
        if (path.join('.') === 'projects' && prop === 'proposeKickoffFromNote') {
          return (input: { noteId: string; language?: 'vi' | 'en' }) => testState.proposeSpy(input);
        }
        if (path.join('.') === 'projects' && prop === 'confirmKickoffFromNote') {
          return (input: Record<string, unknown>) => testState.confirmSpy(input);
        }
        if (path.join('.') === 'notes' && prop === 'update') {
          return (input: Record<string, unknown>) => testState.noteUpdateSpy(input);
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
    useNavigate: () => testState.navigateSpy,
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
        return React.cloneElement(render, { ...rest, onClick: handleClick }, children);
      }
      return React.createElement('button', { type: 'button', ...rest, onClick: handleClick }, children);
    },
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

vi.mock('@ludy/ui/components/popover', async () => {
  const { cloneElement, createContext, isValidElement, useContext, useState } = await import('react');
  const PopoverCtx = createContext<{ open: boolean; setOpen: (v: boolean) => void }>({ open: false, setOpen: () => undefined });
  return {
    Popover: ({
      open: controlledOpen,
      onOpenChange,
      defaultOpen = false,
      children,
    }: {
      open?: boolean;
      onOpenChange?: (next: boolean) => void;
      defaultOpen?: boolean;
      children?: ReactNode;
    }) => {
      const [internalOpen, setInternalOpen] = useState(defaultOpen);
      const open = controlledOpen ?? internalOpen;
      const setOpen = (next: boolean) => {
        if (controlledOpen === undefined) setInternalOpen(next);
        onOpenChange?.(next);
      };
      return <PopoverCtx.Provider value={{ open, setOpen }}>{children}</PopoverCtx.Provider>;
    },
    PopoverTrigger: ({ render, children, ...rest }: { render?: ReactNode; children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(PopoverCtx);
      const onClick = () => ctx.setOpen(!ctx.open);
      if (isValidElement(render)) {
        const rProps = render.props as Record<string, unknown>;
        return cloneElement(
          render as ReactElement<Record<string, unknown>>,
          { ...rest, onClick },
          children ?? (rProps.children as ReactNode),
        );
      }
      return (
        <button type="button" onClick={onClick} {...rest}>
          {children}
        </button>
      );
    },
    PopoverContent: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(PopoverCtx);
      return ctx.open ? <div {...rest}>{children}</div> : null;
    },
    PopoverTitle: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => <div {...rest}>{children}</div>,
  };
});

vi.mock('@ludy/ui/components/dropdown-menu', async () => {
  const { cloneElement, createContext, isValidElement, useContext, useState } = await import('react');
  const MenuCtx = createContext<{ open: boolean; setOpen: (v: boolean) => void }>({ open: false, setOpen: () => undefined });
  return {
    DropdownMenu: ({ children }: { children?: ReactNode }) => {
      const [open, setOpen] = useState(false);
      return <MenuCtx.Provider value={{ open, setOpen }}>{children}</MenuCtx.Provider>;
    },
    DropdownMenuTrigger: ({ render, children, ...rest }: { render?: ReactNode; children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(MenuCtx);
      const onClick = () => ctx.setOpen(!ctx.open);
      if (isValidElement(render)) {
        const rProps = render.props as Record<string, unknown>;
        return cloneElement(
          render as ReactElement<Record<string, unknown>>,
          { ...rest, onClick },
          children ?? (rProps.children as ReactNode),
        );
      }
      return (
        <button type="button" onClick={onClick} {...rest}>
          {children}
        </button>
      );
    },
    DropdownMenuContent: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(MenuCtx);
      return ctx.open ? <div role="menu" {...rest}>{children}</div> : null;
    },
    DropdownMenuItem: ({ children, onClick, ...rest }: { children?: ReactNode; onClick?: () => void } & Record<string, unknown>) => {
      const ctx = useContext(MenuCtx);
      return (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onClick?.();
            ctx.setOpen(false);
          }}
          {...rest}
        >
          {children}
        </button>
      );
    },
    DropdownMenuRadioGroup: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
      <div role="radiogroup" {...rest}>{children}</div>
    ),
    DropdownMenuRadioItem: ({ children, value, onClick, ...rest }: { children?: ReactNode; value: string; onClick?: () => void } & Record<string, unknown>) => {
      const ctx = useContext(MenuCtx);
      return (
        <button
          type="button"
          role="menuitemradio"
          data-value={value}
          onClick={() => {
            onClick?.();
            ctx.setOpen(false);
          }}
          {...rest}
        >
          {children}
        </button>
      );
    },
    DropdownMenuSeparator: () => <hr />,
  };
});

vi.mock('@ludy/ui/components/tabs', async () => {
  const { createContext, useContext, useState } = await import('react');
  const TabsCtx = createContext<{ value: string; onValueChange?: (v: string) => void }>({ value: '' });
  return {
    Tabs: ({ value, defaultValue, onValueChange, children }: { value?: string; defaultValue?: string; onValueChange?: (v: string) => void; children?: ReactNode }) => {
      const [internal, setInternal] = useState(defaultValue ?? '');
      const current = value ?? internal;
      return (
        <TabsCtx.Provider
          value={{
            value: current,
            onValueChange: (next) => {
              if (value === undefined) setInternal(next);
              onValueChange?.(next);
            },
          }}
        >
          <div data-slot="tabs">{children}</div>
        </TabsCtx.Provider>
      );
    },
    TabsList: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
      <div role="tablist" {...rest}>{children}</div>
    ),
    TabsTrigger: ({ value, children, ...rest }: { value: string; children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(TabsCtx);
      return (
        <button type="button" role="tab" aria-selected={ctx.value === value} onClick={() => ctx.onValueChange?.(value)} {...rest}>
          {children}
        </button>
      );
    },
    TabsContent: ({ value, children, ...rest }: { value: string; children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(TabsCtx);
      return ctx.value === value ? <div role="tabpanel" {...rest}>{children}</div> : null;
    },
  };
});

// Bootstrap FakeDom with oninput/onchange before react-dom/client initializes its cached event support check.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { NoteProjectKickoffDialog } = await import('../src/components/notes/note-project-kickoff-dialog.tsx');
const { NoteInspectorPane } = await import('../src/components/note-inspector-pane.tsx');
const { NotesPage } = await import('../src/routes/notes.tsx');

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

function makeNote(overrides: Partial<Note> = {}): Note {
  return {
    id: NOTE_ID,
    authorUserId: 'u-1',
    mine: true,
    notebookId: null,
    visibility: 'private',
    editableByOrg: false,
    tags: [],
    pinned: false,
    tainted: false,
    revision: 3,
    createdAt: '2026-12-15T01:00:00.000Z',
    updatedAt: '2026-12-15T01:00:00.000Z',
    archivedAt: null,
    deletedAt: null,
    title: 'Kế hoạch ra mắt Q4',
    body: [
      'Triển khai gói SME trong quý 4.',
      '',
      '## Giai đoạn 1: Chuẩn bị 2026-11-15',
      '- [ ] Chốt bảng giá',
      '- [x] Họp khởi động (đã xong)',
      '',
      '## Giai đoạn 2: Ra mắt (2026-12-01)',
      '1. Gửi email khách hàng',
    ].join('\n'),
    links: [],
    attachments: [],
    ...overrides,
  };
}

function seedDialogQueries(options: {
  status?: ProjectKickoffFromNoteStatus;
  aiOn?: boolean;
  budgetState?: 'ok' | 'warn' | 'stop';
} = {}) {
  testState.client.setQueryData(
    ['projects', 'kickoffFromNoteStatus', {}],
    options.status ?? { available: true, reason: null, resetOn: null },
  );
  testState.client.setQueryData(['ai', 'meter', { module: 'projects' }], {
    aiOn: options.aiOn ?? true,
    state: options.budgetState ?? 'ok',
    resetAt: '2027-01-01T00:00:00.000Z',
    percent: 10,
  });
}

function setInputValue(node: FakeDomNode, next: string) {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, next);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode, next: string) {
  valueSetter.call(node, next);
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function toggleCheckboxInContainer(container: FakeDomNode, checked: boolean) {
  const input = container.querySelectorAll('input').find((el) => el.type === 'checkbox');
  if (!input) throw new Error('Checkbox input not found');
  input.checked = checked;
  input.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode | null) {
  expect(node).not.toBeNull();
  node!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
}

describe('Wave 21A Slice 4 (#9091): 1-Click Project Kickoff from Notes', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    testState.client.clear();
    testState.projectsInstalled = true;
    testState.search = {};
    testState.navigateSpy.mockReset();
    testState.toastSpy.mockReset();
    testState.invalidateSpy.mockReset();
    testState.proposeSpy.mockReset();
    testState.confirmSpy.mockReset();
    testState.noteUpdateSpy.mockReset();
    testState.buildPreviewSpy.mockClear();
    clearPendingNotesNav();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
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

  it('parses markdown outlines deterministically in linear O(n) time without AI', () => {
    const body = [
      'Giới thiệu dự án **quan trọng** với [[hoso-1|Tài liệu gốc]] và [link](https://example.com).',
      '---',
      '```markdown',
      '## Heading in code fence 2026-08-01',
      '- [ ] Fake task inside fence',
      '```',
      '',
      '## Giai đoạn 1: Khởi động 2026-11-15',
      '- [ ] Chốt *phạm vi* `core_v1`',
      '- [x] Đã họp nội bộ (bỏ qua)',
      `1. Gắn {{task:${NOTE_ID}}} kiểm tra`,
      '',
      '### Giai đoạn 2 - Nghiệm thu (2026-02-30)',
      '- Bàn giao hồ sơ',
      '# Reset Section',
      '- Task ngoài milestone',
    ].join('\n');

    const draft = buildClientNoteKickoffPreview('**Kế hoạch** [[alpha]] {{project:11111111-1111-4111-8111-111111111111}}', body);
    expect(draft.name).toBe('Kế hoạch alpha');
    expect(draft.description).toBe('Giới thiệu dự án quan trọng với Tài liệu gốc và link.');
    expect(draft.milestones).toEqual([
      { tempId: 'm-1', name: 'Giai đoạn 1: Khởi động', targetOn: '2026-11-15' },
      { tempId: 'm-2', name: 'Giai đoạn 2 - Nghiệm thu (2026-02-30)', targetOn: null },
    ]);
    expect(draft.tasks).toEqual([
      { title: 'Chốt phạm vi core_v1', milestoneTempId: 'm-1', priority: null, dueOn: null },
      { title: 'Gắn kiểm tra', milestoneTempId: 'm-1', priority: null, dueOn: null },
      { title: 'Bàn giao hồ sơ', milestoneTempId: 'm-2', priority: null, dueOn: null },
      { title: 'Task ngoài milestone', milestoneTempId: null, priority: null, dueOn: null },
    ]);

    // Empty title falls back cleanly by language.
    expect(buildClientNoteKickoffPreview('   ', '', { language: 'vi' }).name).toBe('Dự án mới');
    expect(buildClientNoteKickoffPreview('   ', '', { language: 'en' }).name).toBe('Untitled project');

    // Enforces bounds (15 milestones, 30 tasks).
    const bigLines: string[] = [];
    for (let i = 1; i <= 20; i += 1) bigLines.push(`## Milestone ${i}`);
    for (let i = 1; i <= 40; i += 1) bigLines.push(`- [ ] Task ${i}`);
    const bounded = buildClientNoteKickoffPreview('Big', bigLines.join('\n'));
    expect(bounded.milestones).toHaveLength(NOTE_KICKOFF_LIMITS.maxMilestonesDraft);
    expect(bounded.tasks).toHaveLength(NOTE_KICKOFF_LIMITS.maxTasks);

    // Worst-case adversarial unmatched syntax stays strict O(n) linear time.
    const adversarial = `${'['.repeat(20_000)} ${'[['.repeat(10_000)} ${'`'.repeat(10_000)} ${'{{task:'.repeat(5_000)}`;
    const t0 = performance.now();
    const cleaned = stripMarkdownSyntaxLinear(adversarial);
    expect(performance.now() - t0).toBeLessThan(150);
    expect(cleaned.length).toBeGreaterThan(0);

    // Duplicate milestone detection ignores whitespace, case, and Unicode NFC differences.
    const dupIds = findDuplicateMilestoneIds([
      { tempId: 'm-1', name: 'Giai đoạn 1' },
      { tempId: 'm-2', name: '  giai đoa\u0323n 1  '.normalize('NFD') },
      { tempId: 'm-3', name: 'Giai đoạn 2' },
    ]);
    expect([...dupIds].sort()).toEqual(['m-1', 'm-2']);
  });

  it('prepends {{project:<id>}} cleanly, avoids duplicates, ignores fenced examples, and respects NOTE_BODY_MAX', () => {
    expect(prependProjectEmbedToNoteBody('## Milestone 1\n- [ ] Task', PROJECT_ID)).toBe(
      `{{project:${PROJECT_ID}}}\n\n## Milestone 1\n- [ ] Task`,
    );
    expect(prependProjectEmbedToNoteBody('\n\n## Intro', PROJECT_ID)).toBe(
      `{{project:${PROJECT_ID}}}\n\n## Intro`,
    );
    expect(prependProjectEmbedToNoteBody('', PROJECT_ID)).toBe(`{{project:${PROJECT_ID}}}\n\n`);

    // Already embedded outside code fences -> skip.
    const alreadyEmbedded = `{{project:${PROJECT_ID.toUpperCase()}}}\n\n## Body`;
    expect(prependProjectEmbedToNoteBody(alreadyEmbedded, PROJECT_ID)).toBe(alreadyEmbedded);

    // Only inside a code fence -> still prepend live embed at top.
    const fencedOnly = `\`\`\`\n{{project:${PROJECT_ID}}}\n\`\`\`\n\n## Body`;
    expect(prependProjectEmbedToNoteBody(fencedOnly, PROJECT_ID)).toBe(
      `{{project:${PROJECT_ID}}}\n\n${fencedOnly}`,
    );

    // Respects NOTE_BODY_MAX without truncating user content.
    const nearLimit = 'a'.repeat(NOTE_BODY_MAX - 10);
    expect(prependProjectEmbedToNoteBody(nearLimit, PROJECT_ID)).toBe(nearLimit);
    expect(prependProjectEmbedToNoteBody(nearLimit, PROJECT_ID).length).toBeLessThanOrEqual(NOTE_BODY_MAX);

    // Idempotency helper retains UUID across identical payloads and rotates on change.
    const first = resolveKickoffIdempotencyKey(null, 'sig-1', () => createKickoffIdempotencyKey());
    expect(first.key).toMatch(/^[0-9a-f-]{36}$/i);
    const retry = resolveKickoffIdempotencyKey(first, 'sig-1', () => 'should-not-regenerate');
    expect(retry.key).toBe(first.key);
    const edited = resolveKickoffIdempotencyKey(first, 'sig-2', () => 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
    expect(edited.key).toBe('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
  });

  it('opens with instant deterministic ProposalSurface, refines with @Vy, and falls back gracefully when AI is off/paused', async () => {
    seedDialogQueries({
      status: { available: false, reason: 'off', resetOn: null },
      aiOn: false,
    });
    const note = makeNote();

    // Instant deterministic SSR render works with AI off and shows fallback banner.
    const aiOffHtml = renderWithIntl(
      'vi',
      <NoteProjectKickoffDialog
        open
        onOpenChange={() => undefined}
        slug="demo"
        note={note}
        editable
      />,
    );
    expect(aiOffHtml).toContain('data-testid="note-project-kickoff-dialog"');
    expect(aiOffHtml).toContain('data-testid="note-kickoff-fallback-banner"');
    expect(aiOffHtml).toContain('data-source="deterministic"');
    expect(aiOffHtml).toContain('border-border bg-card');
    expect(aiOffHtml).not.toContain('data-source-tag="ai"');

    // Now seed live AI availability and mount interactively.
    seedDialogQueries({
      status: { available: true, reason: null, resetOn: null },
      aiOn: true,
    });

    const beforeAction = vi.fn(async () => true);
    const container = await mountNode(
      'vi',
      <NoteProjectKickoffDialog
        open
        onOpenChange={() => undefined}
        slug="demo"
        note={note}
        editable
        beforeAction={beforeAction}
      />,
    );

    const surface = container.querySelector('[data-testid="note-kickoff-proposal-surface"]')!;
    expect(surface.getAttribute('data-source')).toBe('deterministic');
    expect(surface.className).toContain('border-border');
    expect(container.querySelector('[data-testid="proposal-source-tag"]')).toBeNull();

    // Deferred AI refine locks editing controls while in flight; resolving reveals task dueOn for human review.
    let resolvePropose!: (value: ProjectKickoffProposeResult) => void;
    testState.proposeSpy.mockImplementationOnce(
      () =>
        new Promise<ProjectKickoffProposeResult>((resolve) => {
          resolvePropose = resolve;
        }),
    );

    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-kickoff-refine-btn"]'));
      await flushMicrotasks();
    });

    expect((container.querySelector('[data-testid="note-kickoff-name-input"]') as FakeDomNode).disabled).toBe(true);
    expect((container.querySelector('[data-testid="note-kickoff-description-input"]') as FakeDomNode).disabled).toBe(true);
    expect((container.querySelector('[data-testid="note-kickoff-task-title-0"]') as FakeDomNode).disabled).toBe(true);
    expect((container.querySelector('[data-testid="note-kickoff-task-due-0"]') as FakeDomNode).disabled).toBe(true);
    expect((container.querySelector('[data-testid="note-kickoff-add-task-btn"]') as FakeDomNode).disabled).toBe(true);
    expect((container.querySelector('[data-testid="note-kickoff-confirm-btn"]') as FakeDomNode).disabled).toBe(true);
    expect((container.querySelector('[data-testid="note-kickoff-cancel-btn"]') as FakeDomNode).disabled).toBe(false);

    await act(async () => {
      resolvePropose({
        source: 'ai',
        fallbackReason: null,
        proposal: {
          name: 'Dự án Ra mắt Gói SME Q4 (Vy)',
          description: 'Tối ưu quy trình bàn giao cho khách SME.',
          targetOn: '2026-12-20',
          milestones: [{ tempId: 'ai-m1', name: 'Mốc Chuẩn bị', targetOn: '2026-11-20' }],
          tasks: [{ title: 'Hoàn thiện bảng giá gói SME', milestoneTempId: 'ai-m1', priority: 'high', dueOn: '2026-11-18' }],
        },
      });
      await flushMicrotasks();
    });

    expect(beforeAction).toHaveBeenCalledTimes(1);
    expect(testState.proposeSpy).toHaveBeenCalledWith({ noteId: NOTE_ID, language: 'vi' });
    expect(surface.getAttribute('data-source')).toBe('ai');
    expect(surface.className).toContain('border-dashed');
    expect(surface.className).toContain('border-proposal/60');
    expect(container.querySelector('[data-testid="proposal-source-tag"]')?.getAttribute('data-source-tag')).toBe('ai');
    const nameInput = container.querySelector('[data-testid="note-kickoff-name-input"]') as FakeDomNode;
    expect(nameInput.disabled).toBe(false);
    expect(nameInput.value).toBe('Dự án Ra mắt Gói SME Q4 (Vy)');
    const taskDueInput = container.querySelector('[data-testid="note-kickoff-task-due-0"]') as FakeDomNode;
    expect(taskDueInput.disabled).toBe(false);
    expect(taskDueInput.value).toBe('18/11/2026');

    // User can review & edit or clear AI-suggested task due date before confirming.
    testState.noteUpdateSpy.mockResolvedValue({ noteId: NOTE_ID, revision: 2 });
    testState.confirmSpy.mockResolvedValueOnce({
      projectId: PROJECT_ID,
      projectName: 'Dự án Ra mắt Gói SME Q4 (Vy)',
      milestoneCount: 1,
      taskCount: 1,
      linkedNote: true,
    });
    await act(async () => {
      setInputValue(taskDueInput, '25/11/2026');
    });
    await act(async () => {
      container.querySelector('form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushMicrotasks();
    });
    expect(testState.confirmSpy).toHaveBeenCalledTimes(1);
    expect(testState.confirmSpy.mock.calls[0]![0]).toMatchObject({
      source: 'ai',
      tasks: [
        {
          title: 'Hoàn thiện bảng giá gói SME',
          priority: 'high',
          due: taskDueFromDay('2026-11-25', browserTimeZone()),
        },
      ],
    });

    // Clearing the task due date sends due: null.
    await act(async () => {
      setInputValue(container.querySelector('[data-testid="note-kickoff-task-due-0"]')!, '');
    });
    testState.noteUpdateSpy.mockResolvedValue({ noteId: NOTE_ID, revision: 2 });
    testState.confirmSpy.mockResolvedValueOnce({
      projectId: PROJECT_ID,
      projectName: 'Dự án Ra mắt Gói SME Q4 (Vy)',
      milestoneCount: 1,
      taskCount: 1,
      linkedNote: true,
    });
    await act(async () => {
      container.querySelector('form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushMicrotasks();
    });
    expect(testState.confirmSpy).toHaveBeenCalledTimes(2);
    expect(testState.confirmSpy.mock.calls[1]![0]).toMatchObject({
      tasks: [{ title: 'Hoàn thiện bảng giá gói SME', due: null }],
    });

    // If server gracefully falls back to deterministic (e.g. kill switch paused mid-call), preserve current edits & AI provenance while surfacing fallback banner.
    testState.proposeSpy.mockResolvedValueOnce({
      source: 'deterministic',
      fallbackReason: 'paused',
      proposal: buildClientNoteKickoffPreview(note.title, note.body, { language: 'vi' }),
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-kickoff-refine-btn"]'));
      await flushMicrotasks();
    });
    expect(surface.getAttribute('data-source')).toBe('ai');
    expect((container.querySelector('[data-testid="note-kickoff-name-input"]') as FakeDomNode).value).toBe(
      'Dự án Ra mắt Gói SME Q4 (Vy)',
    );
    expect(container.querySelector('[data-testid="note-kickoff-fallback-banner"]')?.textContent).toContain(
      viMessages.notes.projectKickoff.fallback.aiReasons.paused,
    );
    expect(container.querySelector('[data-testid="note-kickoff-fallback-banner"]')?.textContent).not.toContain(
      'cấu trúc ghi chú',
    );
  });

  it('preserves user form edits when proposeMutation returns source: deterministic (#9091, #9293)', async () => {
    seedDialogQueries({
      status: { available: true, reason: null, resetOn: '2027-01-01' },
      aiOn: true,
    });
    const note = makeNote();
    const container = await mountNode(
      'vi',
      <NoteProjectKickoffDialog
        open
        onOpenChange={() => undefined}
        slug="demo"
        note={note}
        editable
      />,
    );

    await act(async () => {
      setInputValue(container.querySelector('[data-testid="note-kickoff-name-input"]')!, 'Tên dự án người dùng đã sửa');
      setInputValue(container.querySelector('[data-testid="note-kickoff-description-input"]')!, 'Mô tả riêng do người dùng viết');
      setInputValue(container.querySelector('[data-testid="note-kickoff-target-on-input"]')!, '30/12/2026');
      setInputValue(container.querySelector('[data-testid="note-kickoff-milestone-name-0"]')!, 'Cột mốc tự sửa');
      setInputValue(container.querySelector('[data-testid="note-kickoff-milestone-date-0"]')!, '19/11/2026');
      setInputValue(container.querySelector('[data-testid="note-kickoff-task-title-0"]')!, 'Đầu việc đã chỉnh tay');
      setSelectValue(container.querySelector('[data-testid="note-kickoff-task-priority-0"]')!, 'high');
      setInputValue(container.querySelector('[data-testid="note-kickoff-task-due-0"]')!, '17/11/2026');
    });

    testState.proposeSpy.mockResolvedValueOnce({
      source: 'deterministic',
      fallbackReason: 'budget',
      proposal: buildClientNoteKickoffPreview(note.title, note.body, { language: 'vi' }),
    });

    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-kickoff-refine-btn"]'));
      await flushMicrotasks();
    });

    expect(container.querySelector('[data-testid="note-kickoff-proposal-surface"]')?.getAttribute('data-source')).toBe(
      'deterministic',
    );
    expect((container.querySelector('[data-testid="note-kickoff-name-input"]') as FakeDomNode).value).toBe(
      'Tên dự án người dùng đã sửa',
    );
    expect((container.querySelector('[data-testid="note-kickoff-description-input"]') as FakeDomNode).value).toBe(
      'Mô tả riêng do người dùng viết',
    );
    expect((container.querySelector('[data-testid="note-kickoff-target-on-input"]') as FakeDomNode).value).toBe('30/12/2026');
    expect((container.querySelector('[data-testid="note-kickoff-milestone-name-0"]') as FakeDomNode).value).toBe(
      'Cột mốc tự sửa',
    );
    expect((container.querySelector('[data-testid="note-kickoff-milestone-date-0"]') as FakeDomNode).value).toBe('19/11/2026');
    expect((container.querySelector('[data-testid="note-kickoff-task-title-0"]') as FakeDomNode).value).toBe(
      'Đầu việc đã chỉnh tay',
    );
    expect((container.querySelector('[data-testid="note-kickoff-task-priority-0"]') as FakeDomNode).value).toBe('high');
    expect((container.querySelector('[data-testid="note-kickoff-task-due-0"]') as FakeDomNode).value).toBe('17/11/2026');
    expect(container.querySelector('[data-testid="note-kickoff-fallback-banner"]')?.textContent).toContain('date:2027-01-01');

    // Stale fallback keeps user edits and surfaces an honest notice without claiming newer note text was loaded.
    testState.proposeSpy.mockResolvedValueOnce({
      source: 'deterministic',
      fallbackReason: 'stale',
      proposal: buildClientNoteKickoffPreview('Tiêu đề mới', '## Mốc mới', { language: 'vi' }),
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-kickoff-refine-btn"]'));
      await flushMicrotasks();
    });
    expect((container.querySelector('[data-testid="note-kickoff-name-input"]') as FakeDomNode).value).toBe(
      'Tên dự án người dùng đã sửa',
    );
    expect(container.querySelector('[data-testid="note-kickoff-fallback-banner"]')?.textContent).toBe(
      viMessages.notes.projectKickoff.fallback.stale,
    );
  });

  it('defers buildClientNoteKickoffPreview while closed across liveBody updates until open is true (#9091, #9293)', async () => {
    seedDialogQueries();
    const note = makeNote();
    const body = domHarness.installScopedDom();
    const docRecord = globalThis.document as unknown as Record<string, unknown>;
    docRecord.oninput = null;
    docRecord.onchange = null;
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const renderDialog = async (isOpen: boolean, nextNote: Note) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.client}>
            <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
              <NoteProjectKickoffDialog
                open={isOpen}
                onOpenChange={() => undefined}
                slug="demo"
                note={nextNote}
                editable
              />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
    };

    testState.buildPreviewSpy.mockClear();
    await renderDialog(false, note);
    expect(testState.buildPreviewSpy).not.toHaveBeenCalled();

    // Simulate keystrokes updating liveBody & liveTitle while dialog remains mounted and closed.
    await renderDialog(false, { ...note, title: 'Gõ nháp 1', body: '## Mốc mới\n- [ ] Việc gõ 1' });
    await renderDialog(false, { ...note, title: 'Gõ nháp 2', body: '## Mốc mới 2\n- [ ] Việc gõ 2' });
    expect(testState.buildPreviewSpy).not.toHaveBeenCalled();

    // Opening the dialog parses once from the latest note content.
    const latestNote = { ...note, title: 'Gõ nháp cuối', body: '## Mốc cuối 2026-12-10\n- [ ] Việc cuối' };
    await renderDialog(true, latestNote);
    expect(testState.buildPreviewSpy).toHaveBeenCalledTimes(1);
    expect(testState.buildPreviewSpy).toHaveBeenCalledWith('Gõ nháp cuối', '## Mốc cuối 2026-12-10\n- [ ] Việc cuối', {
      language: 'vi',
    });
    expect((container.querySelector('[data-testid="note-kickoff-name-input"]') as FakeDomNode).value).toBe('Gõ nháp cuối');

    // Closing, editing liveBody while closed, and reopening parses only on reopen.
    testState.buildPreviewSpy.mockClear();
    await renderDialog(false, latestNote);
    await renderDialog(false, { ...note, title: 'Sau khi đóng 1', body: '## Mốc 1' });
    await renderDialog(false, { ...note, title: 'Sau khi đóng 2', body: '## Mốc 2' });
    expect(testState.buildPreviewSpy).not.toHaveBeenCalled();

    const reopenedNote = { ...note, title: 'Mở lại', body: '## Mốc mở lại\n- [ ] Việc mở lại' };
    await renderDialog(true, reopenedNote);
    expect(testState.buildPreviewSpy).toHaveBeenCalledTimes(1);
    expect(testState.buildPreviewSpy).toHaveBeenCalledWith('Mở lại', '## Mốc mở lại\n- [ ] Việc mở lại', { language: 'vi' });
    expect((container.querySelector('[data-testid="note-kickoff-name-input"]') as FakeDomNode).value).toBe('Mở lại');

    // Mounting directly with open={true} parses once without redundant useEffect re-parsing.
    await domHarness.teardownScopedDom();
    testState.buildPreviewSpy.mockClear();
    await mountNode(
      'vi',
      <NoteProjectKickoffDialog open onOpenChange={() => undefined} slug="demo" note={note} editable />,
    );
    expect(testState.buildPreviewSpy).toHaveBeenCalledTimes(1);
  });

  it('enforces ADR-0037 private-note-to-org warning, validates milestones/tasks, confirms with idempotency key, and prepends embed', async () => {
    seedDialogQueries();
    const note = makeNote({ visibility: 'private', revision: 7 });
    const onOpenChange = vi.fn();
    const onEmbedApplied = vi.fn();
    const onCreated = vi.fn();
    const beforeAction = vi.fn(async () => true);

    testState.confirmSpy.mockResolvedValueOnce({
      projectId: PROJECT_ID,
      projectName: 'Dự án SME Q4 Đã Sửa',
      milestoneCount: 1,
      taskCount: 1,
      linkedNote: true,
    });
    testState.noteUpdateSpy.mockResolvedValueOnce({ noteId: NOTE_ID, revision: 8 });

    const container = await mountNode(
      'vi',
      <NoteProjectKickoffDialog
        open
        onOpenChange={onOpenChange}
        slug="demo"
        note={note}
        editable
        beforeAction={beforeAction}
        getNoteSnapshot={() => ({ body: note.body, revision: 7 })}
        onEmbedApplied={onEmbedApplied}
        onCreated={onCreated}
      />,
    );

    // Private source note defaults to private visibility with zero warning.
    const visSelect = container.querySelector('[data-testid="note-kickoff-visibility-select"]')!;
    expect(visSelect.value).toBe('private');
    expect(container.querySelector('[data-testid="note-kickoff-privacy-warning"]')).toBeNull();

    // Switching visibility to 'org' displays the explicit ADR-0037 privacy warning alert.
    await act(async () => {
      setSelectValue(visSelect, 'org');
    });
    const warningAlert = container.querySelector('[data-testid="note-kickoff-privacy-warning"]');
    expect(warningAlert).not.toBeNull();
    expect(warningAlert!.getAttribute('role')).toBe('alert');
    expect(warningAlert!.textContent).toContain(viMessages.notes.projectKickoff.privacyWarningDescription);

    // Duplicate milestone names (case/accent normalized) block submission client-side before RPC.
    await act(async () => {
      setInputValue(container.querySelector('[data-testid="note-kickoff-milestone-name-1"]')!, '  giai đoạn 1: chuẩn bị  ');
    });
    const form = container.querySelector('form')!;
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushMicrotasks();
    });
    expect(testState.confirmSpy).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="note-kickoff-validation-error"]')?.textContent).toContain(
      viMessages.notes.projectKickoff.errors.duplicateMilestoneName,
    );

    // Removing the duplicate milestone clears linked task milestoneTempId cleanly.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-kickoff-milestone-remove-1"]'));
    });
    expect(container.querySelector('[data-testid="note-kickoff-milestone-row-1"]')).toBeNull();
    expect(container.querySelector('[data-testid="note-kickoff-task-milestone-1"]')?.value).toBe('');

    // Untick second task, edit project name, set priority on task 0.
    await act(async () => {
      setInputValue(container.querySelector('[data-testid="note-kickoff-name-input"]')!, 'Dự án SME Q4 Đã Sửa');
      toggleCheckboxInContainer(container.querySelector('[data-testid="note-kickoff-task-row-1"]')!, false);
      setSelectValue(container.querySelector('[data-testid="note-kickoff-task-priority-0"]')!, 'urgent');
    });

    // Submit -> calls confirmKickoffFromNote with idempotencyKey + calls notes.update with prepended {{project:<id>}}.
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushMicrotasks();
    });

    expect(testState.confirmSpy).toHaveBeenCalledTimes(1);
    const confirmInput = testState.confirmSpy.mock.calls[0]![0];
    expect(confirmInput).toMatchObject({
      noteId: NOTE_ID,
      source: 'deterministic',
      name: 'Dự án SME Q4 Đã Sửa',
      visibility: 'org',
      linkSourceNote: true,
      milestones: [{ tempId: 'm-1', name: 'Giai đoạn 1: Chuẩn bị', targetOn: '2026-11-15' }],
      tasks: [{ title: 'Chốt bảng giá', milestoneTempId: 'm-1', priority: 'urgent', due: null }],
    });
    expect(String(confirmInput.idempotencyKey)).toMatch(/^[0-9a-f-]{36}$/i);

    expect(testState.noteUpdateSpy).toHaveBeenCalledWith({
      noteId: NOTE_ID,
      revision: 7,
      body: `{{project:${PROJECT_ID}}}\n\n${note.body}`,
    });
    expect(onEmbedApplied).toHaveBeenCalledWith(`{{project:${PROJECT_ID}}}\n\n${note.body}`, 8);
    expect(testState.invalidateSpy).toHaveBeenCalled();
    expect(onCreated).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(testState.toastSpy).toHaveBeenCalledTimes(1);
    const toastOptions = (testState.toastSpy.mock.calls[0] as unknown as [string, string, { action?: { run: () => void } }])[2];
    toastOptions?.action?.run();
    expect(testState.navigateSpy).toHaveBeenCalledWith({
      to: '/$slug/projects/$id',
      params: { slug: 'demo', id: PROJECT_ID },
    });
  });

  it('reuses the exact same idempotencyKey across retries of the same payload and handles non-author read-only notes gracefully', async () => {
    seedDialogQueries();
    const sharedOtherNote = makeNote({ mine: false, visibility: 'org', editableByOrg: false });
    testState.confirmSpy
      .mockRejectedValueOnce(new Error('Network glitch'))
      .mockResolvedValueOnce({
        projectId: PROJECT_ID,
        projectName: sharedOtherNote.title,
        milestoneCount: 2,
        taskCount: 2,
        linkedNote: false,
      });

    const container = await mountNode(
      'en',
      <NoteProjectKickoffDialog
        open
        onOpenChange={() => undefined}
        slug="demo"
        note={sharedOtherNote}
        editable={false}
      />,
    );

    // Non-author read-only note: link checkbox disabled + hint visible; embed checkbox hidden; no privacy warning (note is org).
    expect(container.querySelector('[data-testid="note-kickoff-link-author-only-hint"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="note-kickoff-embed-checkbox"]')).toBeNull();
    expect(container.querySelector('[data-testid="note-kickoff-privacy-warning"]')).toBeNull();

    const form = container.querySelector('form')!;
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="note-kickoff-confirm-error"]')?.textContent).toContain('Network glitch');

    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushMicrotasks();
    });

    expect(testState.confirmSpy).toHaveBeenCalledTimes(2);
    expect(testState.confirmSpy.mock.calls[0]![0].idempotencyKey).toBe(
      testState.confirmSpy.mock.calls[1]![0].idempotencyKey,
    );
    expect(testState.confirmSpy.mock.calls[1]![0].linkSourceNote).toBe(false);
    expect(testState.noteUpdateSpy).not.toHaveBeenCalled();
  });

  it('keeps note body and revision in the same snapshot when a concurrent edit advances revision mid-confirm', async () => {
    seedDialogQueries();
    const note = makeNote({ revision: 7 });
    const remoteBody = 'Nội dung mới từ tab khác\n\n## Giai đoạn 1: Chuẩn bị 2026-11-15\n- [ ] Chốt bảng giá';
    let liveSnapshot = { body: note.body, revision: 7 };
    const onEmbedApplied = vi.fn();

    testState.confirmSpy.mockImplementationOnce(async () => {
      // Simulate another tab/refetch advancing both body and revision while confirm is in flight.
      liveSnapshot = { body: remoteBody, revision: 8 };
      return {
        projectId: PROJECT_ID,
        projectName: note.title,
        milestoneCount: 2,
        taskCount: 2,
        linkedNote: true,
      };
    });
    testState.noteUpdateSpy.mockResolvedValueOnce({ noteId: NOTE_ID, revision: 9 });

    const container = await mountNode(
      'vi',
      <NoteProjectKickoffDialog
        open
        onOpenChange={() => undefined}
        slug="demo"
        note={note}
        editable
        beforeAction={async () => true}
        getNoteSnapshot={() => liveSnapshot}
        onEmbedApplied={onEmbedApplied}
      />,
    );

    await act(async () => {
      container.querySelector('form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushMicrotasks();
    });

    expect(testState.noteUpdateSpy).toHaveBeenCalledWith({
      noteId: NOTE_ID,
      revision: 8,
      body: `{{project:${PROJECT_ID}}}\n\n${remoteBody}`,
    });
    expect(onEmbedApplied).toHaveBeenCalledWith(`{{project:${PROJECT_ID}}}\n\n${remoteBody}`, 9);
  });

  it('wires calm entry triggers in ... document menu and Inspector @Vy tab, gated by projectsInstalled() and writer', async () => {
    const note = makeNote();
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
    testState.client.setQueryData(['projects', 'tasksFromNoteStatus', {}], { available: false, reason: 'off', resetOn: null });
    testState.client.setQueryData(['projects', 'list', {}], { projects: [], canWrite: true, truncated: false });
    testState.search = { list: 'mine', note: NOTE_ID };
    seedDialogQueries();

    const container = await mountNode('vi', <NotesPage />);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-doc-more-btn"]'));
    });
    const menuTrigger = container.querySelector('[data-testid="note-kickoff-project-menu-item"]');
    expect(menuTrigger).not.toBeNull();

    // Clicking the menu item opens NoteProjectKickoffDialog; Cancel closes it cleanly.
    await act(async () => {
      clickNode(menuTrigger);
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="note-project-kickoff-dialog"]')).not.toBeNull();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-kickoff-cancel-btn"]'));
    });
    expect(container.querySelector('[data-testid="note-project-kickoff-dialog"]')).toBeNull();

    // Clicking @Vy doc bar button -> compact CTA in Inspector opens NoteProjectKickoffDialog.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-doc-vy-btn"]'));
    });
    const inspectorBtn = container.querySelector('[data-testid="note-inspector-kickoff-project-btn"]');
    expect(inspectorBtn).not.toBeNull();
    await act(async () => {
      clickNode(inspectorBtn);
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="note-project-kickoff-dialog"]')).not.toBeNull();

    // Inspector @Vy tab renders compact CTA card beside NoteTaskProposals.
    const onOpenProjectKickoff = vi.fn();
    const inspectorHtml = renderWithIntl(
      'vi',
      <NoteInspectorPane
        note={note}
        slug="demo"
        role="owner"
        currentList="mine"
        notebooks={[]}
        editable
        mayManage
        writer
        inTrash={false}
        locked={false}
        blocked={false}
        saveConflictOrError={false}
        summarySyncError={false}
        titleValue={note.title}
        bodyValue={note.body}
        tagsValue=""
        onChangeTags={() => undefined}
        onClickTag={() => undefined}
        onChangeNotebook={() => undefined}
        notebookAssignPending={false}
        notebookAssignError={null}
        onAddLink={async () => undefined}
        linkAddPending={false}
        linkAddError={null}
        onClearLinkAddError={() => undefined}
        onRemoveLink={() => undefined}
        removingLinkId={undefined}
        linkRemoveError={null}
        onRestored={async () => undefined}
        onSummaryApplyingChange={() => undefined}
        onSummaryAccepted={async () => undefined}
        onTaskProposalCreated={() => undefined}
        onOpenProjectKickoff={onOpenProjectKickoff}
        activeTab="vy"
      />,
    );
    expect(inspectorHtml).toContain('data-testid="note-inspector-kickoff-project-card"');
    expect(inspectorHtml).toContain('data-testid="note-inspector-kickoff-project-btn"');
    expect(inspectorHtml).toContain('data-testid="note-task-proposals"');

    // Hidden when projects module is uninstalled.
    testState.projectsInstalled = false;
    const noProjectsHtml = renderWithIntl(
      'vi',
      <NoteInspectorPane
        note={note}
        slug="demo"
        role="owner"
        currentList="mine"
        notebooks={[]}
        editable
        mayManage
        writer
        inTrash={false}
        locked={false}
        blocked={false}
        saveConflictOrError={false}
        summarySyncError={false}
        titleValue={note.title}
        bodyValue={note.body}
        tagsValue=""
        onChangeTags={() => undefined}
        onClickTag={() => undefined}
        onChangeNotebook={() => undefined}
        notebookAssignPending={false}
        notebookAssignError={null}
        onAddLink={async () => undefined}
        linkAddPending={false}
        linkAddError={null}
        onClearLinkAddError={() => undefined}
        onRemoveLink={() => undefined}
        removingLinkId={undefined}
        linkRemoveError={null}
        onRestored={async () => undefined}
        onSummaryApplyingChange={() => undefined}
        onSummaryAccepted={async () => undefined}
        onTaskProposalCreated={() => undefined}
        onOpenProjectKickoff={onOpenProjectKickoff}
        activeTab="vy"
      />,
    );
    expect(noProjectsHtml).not.toContain('data-testid="note-inspector-kickoff-project-btn"');
  });

  it('maintains EN/VI parity, <= 140 chars in vi.ts, zero em dashes, and {gm} placeholder hygiene', () => {
    const flatten = (obj: Record<string, unknown>, prefix = ''): Array<[string, string]> =>
      Object.entries(obj)
        .flatMap(([k, v]) => {
          const next = prefix ? `${prefix}.${k}` : k;
          return v && typeof v === 'object' && !Array.isArray(v)
            ? flatten(v as Record<string, unknown>, next)
            : [[next, String(v)] as [string, string]];
        })
        .sort((a, b) => a[0].localeCompare(b[0]));

    const viFlat = flatten(viMessages.notes.projectKickoff as unknown as Record<string, unknown>);
    const enFlat = flatten(en.notes.projectKickoff as unknown as Record<string, unknown>);
    expect(viFlat.map(([k]) => k)).toEqual(enFlat.map(([k]) => k));
    for (const [k, v] of viFlat) {
      expect(v.length, `vi key ${k} exceeds 140 chars`).toBeLessThanOrEqual(140);
    }

    const payload = JSON.stringify([viMessages.notes.projectKickoff, en.notes.projectKickoff]);
    expect(payload).not.toContain('\u2014');
    expect(payload.toLowerCase()).not.toContain('assistant');
    expect(payload.toLowerCase()).not.toContain('trợ lý');
    expect(payload).not.toMatch(/\b(Vy|Ly|Dy|Uy|Hy)\b/);
  });
});
