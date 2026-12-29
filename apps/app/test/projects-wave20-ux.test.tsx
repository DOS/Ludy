// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted DOM tests for Wave 20 Slice 2 (#9019, Refs #9017):
// 2-row Projects/Detail chrome, More overflow menu, Slide-Over Inspector drawer,
// unified Display & Vy controls, decluttered Board cards & List rows, calm 0-task onboarding, and Portfolio summary toggle.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  cloneElement,
  createContext,
  isValidElement,
  useContext,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ProjectBoard,
  ProjectColumn,
  ProjectCustomField,
  ProjectListResult,
  ProjectMilestone,
  ProjectPortfolioOverviewResult,
  ProjectSeat,
  ProjectTaskCard,
} from '@ludy/kernel-contract';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { DEFAULT_PROJECT_DISPLAY_PREFS } from '../src/lib/project-display-prefs.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const authState = vi.hoisted(() => ({ modules: ['projects', 'notes'] as string[] }));
vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: authState.modules }),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'https://app.ludy.vn',
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: vi.fn(),
}));

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
}));

vi.mock('@ludy/ui/components/popover', () => {
  const PopoverCtx = createContext<{ open: boolean; setOpen: (next: boolean) => void }>({
    open: false,
    setOpen: () => undefined,
  });

  function Popover({
    open: controlledOpen,
    onOpenChange,
    defaultOpen = false,
    children,
  }: {
    open?: boolean;
    onOpenChange?: (next: boolean) => void;
    defaultOpen?: boolean;
    children?: ReactNode;
  }) {
    const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
    const open = controlledOpen !== undefined ? controlledOpen : uncontrolledOpen;
    const setOpen = (next: boolean) => {
      if (controlledOpen === undefined) setUncontrolledOpen(next);
      onOpenChange?.(next);
    };
    return <PopoverCtx.Provider value={{ open, setOpen }}>{children}</PopoverCtx.Provider>;
  }

  function PopoverTrigger({
    render,
    children,
    onClick,
    disabled,
    ...rest
  }: {
    render?: ReactElement<Record<string, unknown>>;
    children?: ReactNode;
    onClick?: (e: unknown) => void;
    disabled?: boolean;
    [key: string]: unknown;
  }) {
    const { open, setOpen } = useContext(PopoverCtx);
    const handleClick = (e: unknown) => {
      if (disabled) return;
      onClick?.(e);
      setOpen(!open);
    };
    if (render && isValidElement(render)) {
      return cloneElement(render, { ...rest, disabled, onClick: handleClick }, children);
    }
    return (
      <button type="button" disabled={disabled} onClick={handleClick} {...rest}>
        {children}
      </button>
    );
  }

  function PopoverContent({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) {
    const { open } = useContext(PopoverCtx);
    if (!open) return null;
    return <div {...rest}>{children}</div>;
  }

  function PopoverTitle({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) {
    return <h3 {...rest}>{children}</h3>;
  }

  return { Popover, PopoverTrigger, PopoverContent, PopoverTitle };
});

vi.mock('@ludy/ui/components/dropdown-menu', () => {
  const MenuCtx = createContext<{ open: boolean; setOpen: (next: boolean) => void }>({
    open: false,
    setOpen: () => undefined,
  });
  const RadioCtx = createContext<{ value?: string | undefined; onValueChange?: ((value: string) => void) | undefined }>({});

  function DropdownMenu({
    open: controlledOpen,
    onOpenChange,
    children,
  }: {
    open?: boolean;
    onOpenChange?: (next: boolean) => void;
    children?: ReactNode;
  }) {
    const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
    const open = controlledOpen !== undefined ? controlledOpen : uncontrolledOpen;
    const setOpen = (next: boolean) => {
      if (controlledOpen === undefined) setUncontrolledOpen(next);
      onOpenChange?.(next);
    };
    return <MenuCtx.Provider value={{ open, setOpen }}>{children}</MenuCtx.Provider>;
  }

  function DropdownMenuTrigger({
    render,
    children,
    onClick,
    disabled,
    ...rest
  }: {
    render?: ReactElement<Record<string, unknown>>;
    children?: ReactNode;
    onClick?: (e: unknown) => void;
    disabled?: boolean;
    [key: string]: unknown;
  }) {
    const { open, setOpen } = useContext(MenuCtx);
    const handleClick = (e: unknown) => {
      if (disabled) return;
      onClick?.(e);
      setOpen(!open);
    };
    if (render && isValidElement(render)) {
      return cloneElement(render, { ...rest, disabled, onClick: handleClick }, children);
    }
    return (
      <button type="button" disabled={disabled} onClick={handleClick} {...rest}>
        {children}
      </button>
    );
  }

  function DropdownMenuContent({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) {
    const { open } = useContext(MenuCtx);
    if (!open) return null;
    return (
      <div role="menu" {...rest}>
        {children}
      </div>
    );
  }

  function DropdownMenuItem({
    children,
    onClick,
    disabled,
    ...rest
  }: {
    children?: ReactNode;
    onClick?: (e: unknown) => void;
    disabled?: boolean;
    [key: string]: unknown;
  }) {
    const { setOpen } = useContext(MenuCtx);
    return (
      <button
        type="button"
        role="menuitem"
        disabled={disabled}
        onClick={(e) => {
          if (disabled) return;
          onClick?.(e);
          setOpen(false);
        }}
        {...rest}
      >
        {children}
      </button>
    );
  }

  function DropdownMenuLinkItem({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) {
    return (
      <a role="menuitem" {...rest}>
        {children}
      </a>
    );
  }

  function DropdownMenuRadioGroup({
    value,
    onValueChange,
    children,
    ...rest
  }: {
    value?: string | undefined;
    onValueChange?: ((value: string) => void) | undefined;
    children?: ReactNode;
    [key: string]: unknown;
  }) {
    return (
      <RadioCtx.Provider value={{ value, onValueChange }}>
        <div role="group" {...rest}>
          {children}
        </div>
      </RadioCtx.Provider>
    );
  }

  function DropdownMenuRadioItem({
    value,
    disabled,
    children,
    ...rest
  }: {
    value: string;
    disabled?: boolean;
    children?: ReactNode;
    [key: string]: unknown;
  }) {
    const { setOpen } = useContext(MenuCtx);
    const radio = useContext(RadioCtx);
    return (
      <button
        type="button"
        role="menuitemradio"
        aria-checked={radio.value === value}
        disabled={disabled}
        onClick={() => {
          if (disabled) return;
          radio.onValueChange?.(value);
          setOpen(false);
        }}
        {...rest}
      >
        {children}
      </button>
    );
  }

  function DropdownMenuSeparator() {
    return <hr />;
  }

  return {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuLinkItem,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
  };
});

vi.mock('@ludy/ui/components/sheet', () => {
  const SheetCtx = createContext<{ open: boolean; setOpen: (next: boolean) => void }>({
    open: false,
    setOpen: () => undefined,
  });

  function Sheet({
    open: controlledOpen,
    onOpenChange,
    children,
  }: {
    open?: boolean;
    onOpenChange?: (next: boolean) => void;
    children?: ReactNode;
  }) {
    const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
    const open = controlledOpen !== undefined ? controlledOpen : uncontrolledOpen;
    const setOpen = (next: boolean) => {
      if (controlledOpen === undefined) setUncontrolledOpen(next);
      onOpenChange?.(next);
    };
    return <SheetCtx.Provider value={{ open, setOpen }}>{children}</SheetCtx.Provider>;
  }

  function SheetTrigger({ render, children, ...rest }: { render?: ReactElement<Record<string, unknown>>; children?: ReactNode; [key: string]: unknown }) {
    const { open, setOpen } = useContext(SheetCtx);
    const onClick = () => setOpen(!open);
    if (render && isValidElement(render)) return cloneElement(render, { ...rest, onClick }, children);
    return (
      <button type="button" onClick={onClick} {...rest}>
        {children}
      </button>
    );
  }

  function SheetClose({ render, children, ...rest }: { render?: ReactElement<Record<string, unknown>>; children?: ReactNode; [key: string]: unknown }) {
    const { setOpen } = useContext(SheetCtx);
    const onClick = () => setOpen(false);
    if (render && isValidElement(render)) return cloneElement(render, { ...rest, onClick }, children);
    return (
      <button type="button" onClick={onClick} {...rest}>
        {children}
      </button>
    );
  }

  function SheetContent({
    children,
    closeLabel: _closeLabel,
    side: _side,
    showCloseButton: _showCloseButton,
    ...rest
  }: {
    children?: ReactNode;
    closeLabel?: string;
    side?: 'left' | 'right';
    showCloseButton?: boolean;
    [key: string]: unknown;
  }) {
    const { open } = useContext(SheetCtx);
    if (!open) return null;
    return (
      <div role="dialog" {...rest}>
        {children}
      </div>
    );
  }

  function SheetHeader({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) {
    return <div {...rest}>{children}</div>;
  }

  function SheetBody({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) {
    return <div {...rest}>{children}</div>;
  }

  function SheetFooter({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) {
    return <div {...rest}>{children}</div>;
  }

  function SheetTitle({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) {
    return <h2 {...rest}>{children}</h2>;
  }

  function SheetDescription({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) {
    return <p {...rest}>{children}</p>;
  }

  return {
    Sheet,
    SheetBody,
    SheetClose,
    SheetContent,
    SheetDescription,
    SheetFooter,
    SheetHeader,
    SheetTitle,
    SheetTrigger,
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.queryClient = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => ({
            queryKey: [...path, args?.input ?? {}],
            queryFn: () => Promise.reject(new Error('not fetched in unit test')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'call') return () => Promise.resolve({});
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    client: node([]),
    clientForOrg: () => node([]),
    orpc: node([]),
    queryClient: testState.queryClient,
    errorMessage: String,
  };
});

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    useParams: () => ({ slug: 'demo-org', id: '00000000-0000-4000-8000-000000000001' }),
    useNavigate: () => () => Promise.resolve(),
    useLocation: () => ({ pathname: '/demo-org/projects/00000000-0000-4000-8000-000000000001', searchStr: '' }),
    Link: ({ children, to, ...rest }: { children?: ReactNode; to?: string } & Record<string, unknown>) =>
      createElement('a', { href: to ?? '#', ...rest }, children),
  };
});

const { ProjectsPage, ProjectDetailView } = await import('../src/routes/projects.tsx');
const { ProjectBoardView } = await import('../src/components/project-board.tsx');
const { ProjectDisplayPopover } = await import('../src/components/project-display-popover.tsx');
const { ProjectPortfolioView } = await import('../src/components/projects/project-portfolio-view.tsx');
const { ProjectSpreadsheetView } = await import('../src/components/projects/project-spreadsheet-view.tsx');
const { ProjectWorkToolbar, resolveVyQuickMenuActions } = await import(
  '../src/components/project-work-toolbar.tsx'
);

const PROJECT_ID = '00000000-0000-4000-8000-000000000001';
const SEAT: ProjectSeat = {
  id: '00000000-0000-4000-8000-000000000011',
  title: 'Trưởng nhóm',
  status: 'active',
  onProject: true,
  holder: { type: 'user', userId: 'u-1', displayName: 'Minh', email: 'minh@example.com' },
};

const CUSTOM_FIELD_BUDGET: ProjectCustomField = {
  id: 'cf-1',
  projectId: PROJECT_ID,
  key: 'budget',
  name: 'Ngân sách',
  fieldType: 'money',
  options: null,
  showOnCard: true,
  showInPortal: false,
  position: 0,
  archivedAt: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const COL_TODO: ProjectColumn = {
  id: 'col-todo',
  projectId: PROJECT_ID,
  name: 'Cần làm',
  taskStatus: 'todo',
  color: 'neutral',
  wipLimit: null,
  sortKey: 'a0',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const COL_DEV: ProjectColumn = {
  id: 'col-dev',
  projectId: PROJECT_ID,
  name: 'Đang làm',
  taskStatus: 'in_progress',
  color: 'primary',
  wipLimit: 3,
  sortKey: 'a1',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const MILESTONE: ProjectMilestone = {
  id: 'ms-1',
  projectId: PROJECT_ID,
  name: 'Mốc v1',
  description: null,
  status: 'open',
  targetOn: '2026-12-25',
  sortKey: 'a0',
  taskCount: 1,
  doneTaskCount: 0,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

function makeTask(overrides: Partial<ProjectTaskCard> = {}): ProjectTaskCard {
  return {
    id: '00000000-0000-4000-8000-000000000101',
    title: 'Kiểm tra hóa đơn đầu vào',
    description: null,
    status: 'todo',
    columnId: null,
    assigneePositionId: null,
    due: null,
    startOn: null,
    tainted: false,
    checkedOut: false,
    commentCount: 0,
    checklist: [],
    priority: 'none',
    issueType: 'task',
    milestoneId: null,
    milestoneName: null,
    labels: [],
    cycleId: null,
    storyPoints: null,
    taskKey: 'LUD-12',
    parentTaskId: null,
    subIssueCount: 0,
    subIssueDoneCount: 0,
    attachmentCount: 0,
    openBlockerCount: 0,
    blockingCount: 0,
    recurrence: null,
    customFields: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    addedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeBoard(overrides: Partial<ProjectBoard> = {}): ProjectBoard {
  return {
    project: {
      id: PROJECT_ID,
      name: 'Dự án Wave 20',
      description: 'Tối giản giao diện Linear/Plane',
      ownerUserId: 'u-1',
      ownerName: 'Minh',
      status: 'active',
      visibility: 'org',
      canManage: true,
      canWrite: true,
      cyclesEnabled: true,
      pointsEnabled: true,
      githubEnabled: true,
      taskKeyPrefix: 'LUD',
      goals: [
        {
          linkId: 'gl-1',
          id: 'goal-1',
          title: 'Q4 Launch',
          computedProgressPct: '60',
          quarter: '2026-Q4',
          status: 'active',
          progressMode: 'auto_tasks',
        },
      ],
      budgetSummary: {
        hasBudget: true,
        billingMode: 'retainer',
        currency: 'VND',
        budgetAmount: '10000000.00',
        spentAmount: '5000000.00',
        unbilledAmount: '0.00',
        remainingAmount: '5000000.00',
        burnPct: '50.00',
        budgetHours: '20.00',
        hoursUsed: '10.00',
        remainingHours: '10.00',
        hoursBurnPct: '50.00',
        status: 'healthy',
      },
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
    members: [{ userId: 'u-1', role: 'owner', displayName: 'Minh', email: null, onProject: true }],
    seats: [SEAT],
    isTeamOrg: true,
    viewerHasSeat: true,
    tasks: [makeTask()],
    columns: [COL_TODO, COL_DEV],
    milestones: [MILESTONE],
    labels: [],
    issueTemplates: [],
    customFields: [CUSTOM_FIELD_BUDGET],
    customFieldRollups: [
      {
        fieldId: 'cf-1',
        fieldName: 'Ngân sách',
        fieldType: 'money',
        currencyCode: 'VND',
        sum: '1000000.00',
        avg: '1000000.00',
        count: 1,
      },
    ],
    goalsEnabled: true,
    totalVisible: 1,
    hiddenByEntityCount: 0,
    truncated: false,
    ...overrides,
  };
}

function wrap(locale: 'vi' | 'en', node: ReactNode): ReactNode {
  return (
    <QueryClientProvider client={testState.queryClient}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>
  );
}

const domHarness = createScopedDomHarness();

afterEach(async () => {
  await domHarness.teardownScopedDom();
  testState.queryClient.clear();
});

async function clickNode(node: FakeDomNode | null | undefined): Promise<void> {
  expect(node).not.toBeNull();
  await act(async () => {
    node!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
}

describe('Wave 20 Slice 2: Decluttered Projects Workspace (#9019)', () => {
  it('moves ProjectsGoalsToggleControl into index Settings popover on /projects', async () => {
    testState.queryClient.setQueryData(['projects', 'settings', 'get', {}], {
      goalsEnabled: false,
      canToggle: true,
    });
    const listData: ProjectListResult = { canWrite: true, truncated: false, projects: [] };
    testState.queryClient.setQueryData(['projects', 'list', { status: ['active', 'on_hold', 'done'] }], listData);

    const ssrHtml = renderToStaticMarkup(wrap('vi', <ProjectsPage />));
    expect(ssrHtml).toContain('data-testid="projects-settings-popover-trigger"');
    expect(ssrHtml).not.toContain('data-testid="projects-goals-toggle"');
    const settingsBtn = /<button\b[^>]*data-testid="projects-settings-popover-trigger"[^>]*>/.exec(ssrHtml)?.[0] ?? '';
    expect(settingsBtn).toContain('max-md:min-w-11');
    expect(settingsBtn).toContain('max-md:min-h-11');
    expect(viMessages.projects.viewSwitcher.retainers).toBe('Vận hành định kỳ');
    const collectLeafStrings = (node: unknown, out: string[] = []): string[] => {
      if (typeof node === 'string') {
        out.push(node);
      } else if (node && typeof node === 'object') {
        for (const value of Object.values(node)) {
          collectLeafStrings(value, out);
        }
      }
      return out;
    };
    for (const section of [
      viMessages.projects,
      viMessages.projectRetainerOps,
      viMessages.projectCashInflows,
      viMessages.finance.cashForecast.projectInflows,
    ]) {
      for (const copy of collectLeafStrings(section)) {
        expect(copy).not.toMatch(/retainer/i);
      }
    }

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(wrap('vi', <ProjectsPage />));
    });

    await clickNode(container.querySelector('[data-testid="projects-settings-popover-trigger"]'));
    expect(container.querySelector('[data-testid="projects-settings-popover"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="projects-goals-toggle"]')).not.toBeNull();
  });

  it('keeps /projects/:id header strictly to primary tabs + More overflow, hides legacy strips, and opens Slide-Over Inspector drawer', async () => {
    const board = makeBoard();
    testState.queryClient.setQueryData(['projects', 'board', { projectId: PROJECT_ID }], board);
    testState.queryClient.setQueryData(['projects', 'listCycles', { projectId: PROJECT_ID }], {
      cycles: [],
      backlogTaskCount: 0,
      backlogPoints: 0,
      hiddenByEntityCount: 0,
      truncated: false,
    });

    const restingHtml = renderToStaticMarkup(wrap('vi', <ProjectDetailView />));
    // Primary tabs only
    expect(restingHtml).toContain('data-testid="project-tab-work-items"');
    expect(restingHtml).toContain('data-testid="view-toggle-comms"');
    expect(restingHtml).toContain('data-testid="view-toggle-time"');
    expect(restingHtml).toContain('data-testid="view-toggle-notes"');
    expect(restingHtml).toContain('data-testid="project-tabs-more-trigger"');
    expect(restingHtml).toContain('data-testid="project-info-drawer-trigger"');
    // Moved strips removed from resting view
    expect(restingHtml).not.toContain('data-testid="project-custom-fields-toolbar"');
    expect(restingHtml).not.toContain('data-testid="project-header-goal-alignment"');
    expect(restingHtml).not.toContain('data-testid="project-milestones-strip"');
    expect(restingHtml).not.toContain('data-testid="project-budget-pill"');
    expect(restingHtml).not.toContain('data-testid="project-github-active-pill"');
    // Rollups behind compact trigger in toolbar, single CSV button
    expect(restingHtml).toContain('data-testid="project-rollups-toggle"');
    expect((restingHtml.match(/data-testid="project-export-csv-button"/g) ?? [])).toHaveLength(1);

    // Mount in DOM to verify More menu and Inspector Drawer interactions
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(wrap('vi', <ProjectDetailView />));
    });

    // Open More overflow menu: secondary tabs + cycles + milestones + strip toggle
    await clickNode(container.querySelector('[data-testid="project-tabs-more-trigger"]'));
    const moreMenu = container.querySelector('[data-testid="project-tabs-more-menu"]');
    expect(moreMenu).not.toBeNull();
    expect(moreMenu!.querySelector('[data-testid="view-toggle-triage"]')?.getAttribute('role')).toBe('menuitem');
    expect(moreMenu!.querySelector('[data-testid="view-toggle-analytics"]')).not.toBeNull();
    expect(moreMenu!.querySelector('[data-testid="view-toggle-portal"]')).not.toBeNull();
    expect(moreMenu!.querySelector('[data-testid="project-tab-cycles"]')).not.toBeNull();
    expect(moreMenu!.querySelector('[data-testid="project-milestones-button"]')).not.toBeNull();
    expect(moreMenu!.querySelector('[data-testid="project-milestones-strip-toggle"]')).not.toBeNull();

    // Open Milestones strip toggle -> reveals strip cleanly
    await clickNode(moreMenu!.querySelector('[data-testid="project-milestones-strip-toggle"]'));
    expect(container.querySelector('[data-testid="project-milestones-strip"]')).not.toBeNull();

    // Open Slide-Over Inspector Drawer -> reveals Goals, Budget pill, Members & GitHub pill
    await clickNode(container.querySelector('[data-testid="project-info-drawer-trigger"]'));
    const drawer = container.querySelector('[data-testid="project-info-drawer"]');
    expect(drawer).not.toBeNull();
    expect(drawer!.querySelector('[data-testid="project-header-goal-alignment"]')).not.toBeNull();
    expect(drawer!.querySelector('[data-testid="project-budget-pill"]')).not.toBeNull();
    expect(drawer!.querySelector('[data-testid="project-detail-members-pill"]')).not.toBeNull();
    expect(drawer!.querySelector('[data-testid="project-github-active-pill"]')).not.toBeNull();
  });

  it('folds custom field sort, Table columns picker, and Calendar @Vy schedule cleanly into Display & WorkToolbar', () => {
    const actions = {
      setGroupBy: () => undefined,
      setSwimlaneBy: () => undefined,
      setShowEmptyCols: () => undefined,
      setShowSubIssues: () => undefined,
      setShowCompleted: () => undefined,
      toggleProperty: () => undefined,
      reset: () => undefined,
    };

    const displayHtml = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectDisplayPopover
          prefs={DEFAULT_PROJECT_DISPLAY_PREFS}
          actions={actions}
          view="table"
          defaultOpen
          customFields={[CUSTOM_FIELD_BUDGET]}
          sortByCustomFieldId="cf-1"
          sortDirection="desc"
          onCustomFieldSortChange={() => undefined}
          onSortDirectionToggle={() => undefined}
          spreadsheetProjectId={PROJECT_ID}
        />,
      ),
    );
    expect(displayHtml).toContain('data-testid="project-custom-field-sort"');
    expect(displayHtml).toContain('data-testid="project-custom-field-sort-direction"');
    expect(displayHtml).toContain('data-testid="spreadsheet-columns-picker"');
    expect(displayHtml).toContain('data-testid="spreadsheet-col-toggle-title"');

    const tableHtml = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectSpreadsheetView
          slug="demo-org"
          projectId={PROJECT_ID}
          tasks={[makeTask()]}
          seats={[SEAT]}
          customFields={[CUSTOM_FIELD_BUDGET]}
          hideTopBar
          canEdit
          includeCancelled={false}
          creatingTask={false}
          onMoveStatus={() => undefined}
          onCreateTask={() => undefined}
          onEditTask={() => undefined}
        />,
      ),
    );
    expect(tableHtml).not.toContain('data-testid="spreadsheet-columns-picker-trigger"');
    expect(tableHtml).not.toContain('data-testid="spreadsheet-row-count"');

    expect(
      resolveVyQuickMenuActions({ canEdit: true, hasProposeFromSource: true, hasCalendarSchedule: true }),
    ).toEqual(['weekly_status', 'calendar_schedule', 'propose_from_source']);

    const toolbarHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectWorkToolbar
          view="calendar"
          onViewChange={() => undefined}
          search=""
          onSearchChange={() => undefined}
          savedViews={[]}
          activeSavedViewId={null}
          onSelectSavedView={() => undefined}
          filterSlot={<span />}
          displaySlot={<span />}
          canEdit
          onOpenWeeklyStatus={() => undefined}
          onToggleCalendarSchedule={() => undefined}
          showExportCsv
          exportCsvDisabled={false}
          onExportCsv={() => undefined}
        />,
      ),
    );
    expect(toolbarHtml).toContain('data-testid="project-vy-quick-menu"');
  });

  it('declutters Board cards & List rows while keeping Move-to-column menu, status dot popover & checkedOut locks', async () => {
    const unlocked = makeTask({ id: 't-unlocked', title: 'Việc mở', columnId: COL_TODO.id, checkedOut: false });
    const locked = makeTask({ id: 't-locked', title: 'Việc đang khóa', columnId: COL_DEV.id, checkedOut: true });
    const movedCols: Array<{ id: string; colId: string }> = [];
    const movedStatuses: Array<{ id: string; status: string }> = [];
    const vyOpenedIds: string[] = [];

    const boardHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBoardView
          slug="demo-org"
          view="board"
          tasks={[unlocked, locked]}
          seats={[SEAT]}
          columns={[COL_TODO, COL_DEV]}
          canEdit
          includeCancelled={false}
          creatingTask={false}
          onMoveStatus={(id, st) => movedStatuses.push({ id, status: st })}
          onMoveColumn={(id, col) => movedCols.push({ id, colId: col.id })}
          onCreateTask={() => undefined}
          onQuickVyTask={(task) => vyOpenedIds.push(task.id)}
          onEditTask={() => undefined}
          onRemoveTask={() => undefined}
        />,
      ),
    );
    expect(boardHtml).not.toContain('card-column-switcher');
    expect(boardHtml).toContain('md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100');

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectBoardView
            slug="demo-org"
            view="board"
            tasks={[unlocked, locked]}
            seats={[SEAT]}
            columns={[COL_TODO, COL_DEV]}
            canEdit
            includeCancelled={false}
            creatingTask={false}
            onMoveStatus={(id, st) => movedStatuses.push({ id, status: st })}
            onMoveColumn={(id, col) => movedCols.push({ id, colId: col.id })}
            onCreateTask={() => undefined}
            onQuickVyTask={(task) => vyOpenedIds.push(task.id)}
            onEditTask={() => undefined}
            onRemoveTask={() => undefined}
          />,
        ),
      );
    });

    // Unlocked card overflow menu allows moving to column
    const unlockedCard = container.querySelector('[data-testid="project-task-card"][data-task-id="t-unlocked"]');
    await clickNode(unlockedCard?.querySelector('[data-testid="task-card-menu-trigger"]'));
    await clickNode(unlockedCard?.querySelector(`[data-testid="card-move-column-option-${COL_DEV.id}"]`));
    expect(movedCols).toEqual([{ id: 't-unlocked', colId: COL_DEV.id }]);

    // Checked-out card disables Move to column menu options
    const lockedCard = container.querySelector('[data-testid="project-task-card"][data-task-id="t-locked"]');
    await clickNode(lockedCard?.querySelector('[data-testid="task-card-menu-trigger"]'));
    const lockedColOption = lockedCard?.querySelector(`[data-testid="card-move-column-option-${COL_TODO.id}"]`);
    expect(lockedColOption?.disabled).toBe(true);

    // List view: 1-line row, interactive status dot popover, and overflow menu with @Vy
    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectBoardView
            slug="demo-org"
            view="list"
            tasks={[unlocked, locked]}
            seats={[SEAT]}
            columns={[COL_TODO, COL_DEV]}
            canEdit
            includeCancelled={false}
            creatingTask={false}
            onMoveStatus={(id, st) => movedStatuses.push({ id, status: st })}
            onMoveColumn={(id, col) => movedCols.push({ id, colId: col.id })}
            onCreateTask={() => undefined}
            onQuickVyTask={(task) => vyOpenedIds.push(task.id)}
            onEditTask={() => undefined}
            onRemoveTask={() => undefined}
          />,
        ),
      );
    });

    await clickNode(
      container
        .querySelector('[data-testid="project-list-row"][data-task-id="t-unlocked"]')
        ?.querySelector('[data-testid="list-row-status-trigger"]'),
    );
    await clickNode(container.querySelector(`[data-testid="list-column-option-${COL_DEV.id}"]`));
    expect(movedCols).toEqual([
      { id: 't-unlocked', colId: COL_DEV.id },
      { id: 't-unlocked', colId: COL_DEV.id },
    ]);

    const listRowUnlocked = container.querySelector('[data-testid="project-list-row"][data-task-id="t-unlocked"]');
    await clickNode(listRowUnlocked?.querySelector('[data-testid="list-row-menu-trigger"]'));
    await clickNode(listRowUnlocked?.querySelector('[data-testid="task-quick-vy-button"]'));
    expect(vyOpenedIds).toEqual(['t-unlocked']);
  });

  it('renders calm 0-task onboarding canvas when unfiltered and collapses Portfolio summary until toggled', async () => {
    const emptyUnfilteredHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBoardView
          slug="demo-org"
          view="board"
          tasks={[]}
          seats={[]}
          canEdit
          includeCancelled={false}
          creatingTask={false}
          isFiltered={false}
          onOpenAddTask={() => undefined}
          onOpenVyPropose={() => undefined}
          onOpenFromTemplate={() => undefined}
          onMoveStatus={() => undefined}
          onCreateTask={() => undefined}
          onEditTask={() => undefined}
          onRemoveTask={() => undefined}
        />,
      ),
    );
    expect(emptyUnfilteredHtml).toContain('data-testid="project-empty-onboarding"');
    expect(emptyUnfilteredHtml).toContain('data-testid="empty-onboarding-add-task"');
    expect(emptyUnfilteredHtml).toContain('data-testid="empty-onboarding-vy-propose"');
    expect(emptyUnfilteredHtml).toContain('data-testid="empty-onboarding-template"');
    expect(emptyUnfilteredHtml).not.toContain('data-testid="project-column"');

    const emptyFilteredHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBoardView
          slug="demo-org"
          view="board"
          tasks={[]}
          seats={[]}
          canEdit
          includeCancelled={false}
          creatingTask={false}
          isFiltered={true}
          onMoveStatus={() => undefined}
          onCreateTask={() => undefined}
          onEditTask={() => undefined}
          onRemoveTask={() => undefined}
        />,
      ),
    );
    expect(emptyFilteredHtml).not.toContain('data-testid="project-empty-onboarding"');
    expect(emptyFilteredHtml).toContain('data-testid="project-column"');

    const portfolioData: ProjectPortfolioOverviewResult = {
      asOfDate: '2026-12-15',
      canWrite: true,
      truncated: false,
      totals: {
        projectCount: 1,
        onTrackCount: 1,
        atRiskCount: 0,
        offTrackCount: 0,
        unsetHealthCount: 0,
        totalTasks: 4,
        completedTasks: 2,
        overdueTasks: 0,
      },
      owners: [{ userId: 'u-1', displayName: 'Minh', email: 'minh@example.com' }],
      workload: [
        {
          userId: 'u-1',
          displayName: 'Minh',
          email: 'minh@example.com',
          activeTaskCount: 2,
          overdueTaskCount: 0,
          projectCount: 1,
        },
      ],
      projects: [],
    };
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectPortfolioView
            slug="demo-org"
            isPending={false}
            error={null}
            isFetching={false}
            refetch={() => undefined}
            healthFilter="all"
            ownerFilter=""
            search=""
            includeArchived={false}
            onHealthFilterChange={() => undefined}
            onOwnerFilterChange={() => undefined}
            onSearchChange={() => undefined}
            onIncludeArchivedChange={() => undefined}
            data={portfolioData}
          />,
        ),
      );
    });

    expect(container.querySelector('[data-testid="portfolio-summary-strip"]')).toBeNull();
    expect(container.querySelector('[data-testid="portfolio-workload-strip"]')).toBeNull();
    await clickNode(container.querySelector('[data-testid="portfolio-summary-toggle"]'));
    expect(container.querySelector('[data-testid="portfolio-summary-strip"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="portfolio-workload-strip"]')).not.toBeNull();
  });
});
