// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted DOM tests for Wave 22 Slice 3 (#9216, Refs #9213):
//   - runViewTransition & taskViewTransitionName (supported, unsupported, reduced motion, error safety, focus restore)
//   - 0ms optimistic TanStack Query cache updates + rollback + error toast (Inline*Editor, createTask, removeTask, concurrent fields)
//   - Popover pickers replacing raw <NativeSelect> in QuickAddTask & sub-issue mode selector + keyboard nav
//   - Kanban tactile drag-lift, column CSS isolation rules, and View Transitions morphing across project views.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  act,
  cloneElement,
  createContext,
  isValidElement,
  useContext,
  useEffect,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ProjectBoard,
  ProjectColumn,
  ProjectMilestone,
  ProjectSeat,
  ProjectTaskCard,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const rpcControls = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  currentOrg: 'demo-org' as string | null,
  toastCalls: [] as Array<{ message: unknown; kind: string | undefined }>,
  setMetadataQueue: [] as Array<(input: Record<string, unknown>) => Promise<unknown>>,
  tasksUpdateQueue: [] as Array<(input: Record<string, unknown>) => Promise<unknown>>,
  createTaskQueue: [] as Array<(input: Record<string, unknown>) => Promise<unknown>>,
  removeTaskQueue: [] as Array<(input: Record<string, unknown>) => Promise<unknown>>,
  setTaskDatesQueue: [] as Array<(input: Record<string, unknown>) => Promise<unknown>>,
  setMetadataCalls: [] as Array<Record<string, unknown>>,
  tasksUpdateCalls: [] as Array<Record<string, unknown>>,
  createTaskCalls: [] as Array<Record<string, unknown>>,
  removeTaskCalls: [] as Array<Record<string, unknown>>,
  setTaskDatesCalls: [] as Array<Record<string, unknown>>,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['projects', 'notes'] }),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'https://app.ludy.vn',
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: unknown, kind?: string) => {
    rpcControls.toastCalls.push({ message, kind });
  },
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  rpcControls.queryClient = new QC({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
      mutations: { retry: false },
    },
  });

  const dispatchRpc = async (fullPath: string, input: Record<string, unknown>) => {
    if (fullPath === 'projects.task.setMetadata') {
      rpcControls.setMetadataCalls.push(input);
      const next = rpcControls.setMetadataQueue.shift();
      if (next) return next(input);
      return {
        projectId: input.projectId,
        taskId: input.taskId,
        priority: input.priority ?? 'none',
        issueType: input.issueType ?? 'task',
        milestoneId: input.milestoneId ?? null,
        labels: [],
      };
    }
    if (fullPath === 'tasks.update') {
      rpcControls.tasksUpdateCalls.push(input);
      const next = rpcControls.tasksUpdateQueue.shift();
      if (next) return next(input);
      return { taskId: input.id, revision: ((input.expectedRevision as number | undefined) ?? 1) + 1 };
    }
    if (fullPath === 'projects.createTask') {
      rpcControls.createTaskCalls.push(input);
      const next = rpcControls.createTaskQueue.shift();
      if (next) return next(input);
      return { projectId: input.projectId, taskId: 'server-created-task-id' };
    }
    if (fullPath === 'projects.removeTask') {
      rpcControls.removeTaskCalls.push(input);
      const next = rpcControls.removeTaskQueue.shift();
      if (next) return next(input);
      return { projectId: input.projectId, taskId: input.taskId, removed: true };
    }
    if (fullPath === 'projects.setTaskDates') {
      rpcControls.setTaskDatesCalls.push(input);
      const next = rpcControls.setTaskDatesQueue.shift();
      if (next) return next(input);
      return { projectId: input.projectId, taskId: input.taskId };
    }
    return {};
  };

  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string | symbol) => {
        if (typeof prop === 'symbol' || prop === 'then' || prop === 'catch' || prop === 'finally') {
          return undefined;
        }
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => ({
            queryKey: [...path, args?.input ?? {}],
            queryFn: () => Promise.reject(new Error('not fetched in unit test')),
          });
        }
        if (prop === 'mutationOptions') {
          const fullPath = path.join('.');
          return (opts: Record<string, unknown> = {}) => ({
            ...opts,
            mutationFn: (input: Record<string, unknown>) => dispatchRpc(fullPath, input),
          });
        }
        if (prop === 'call') {
          const fullPath = path.join('.');
          return (input: Record<string, unknown>) => dispatchRpc(fullPath, input);
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });

  return {
    client: node([]),
    clientForOrg: () => node([]),
    orpc: node([]),
    queryClient: rpcControls.queryClient,
    getCurrentOrg: () => rpcControls.currentOrg,
    setCurrentOrg: (slug: string | null) => {
      rpcControls.currentOrg = slug;
    },
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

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

vi.mock('@ludy/ui/components/dialog', () => {
  const DialogCtx = createContext<{ open: boolean; setOpen: (next: boolean) => void }>({
    open: false,
    setOpen: () => undefined,
  });

  function Dialog({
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
    return <DialogCtx.Provider value={{ open, setOpen }}>{children}</DialogCtx.Provider>;
  }

  function DialogTrigger({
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
    const { open, setOpen } = useContext(DialogCtx);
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

  function DialogClose({
    render,
    children,
    onClick,
    ...rest
  }: {
    render?: ReactElement<Record<string, unknown>>;
    children?: ReactNode;
    onClick?: (e: unknown) => void;
    [key: string]: unknown;
  }) {
    const { setOpen } = useContext(DialogCtx);
    const handleClick = (e: unknown) => {
      onClick?.(e);
      setOpen(false);
    };
    if (render && isValidElement(render)) {
      return cloneElement(render, { ...rest, onClick: handleClick }, children);
    }
    return (
      <button type="button" onClick={handleClick} {...rest}>
        {children}
      </button>
    );
  }

  function DialogContent({
    children,
    closeLabel: _closeLabel,
    variant: _variant,
    finalFocus: _finalFocus,
    ...rest
  }: {
    children?: ReactNode;
    closeLabel?: string;
    variant?: string;
    finalFocus?: unknown;
    [key: string]: unknown;
  }) {
    const { open } = useContext(DialogCtx);
    if (!open) return null;
    return (
      <div role="dialog" {...rest}>
        {children}
      </div>
    );
  }

  const wrap =
    (tag: 'div' | 'h2' | 'p') =>
    ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => {
      if (tag === 'h2') return <h2 {...rest}>{children}</h2>;
      if (tag === 'p') return <p {...rest}>{children}</p>;
      return <div {...rest}>{children}</div>;
    };

  return {
    Dialog,
    DialogClose,
    DialogContent,
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
    DialogTrigger,
  };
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

  return {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuLinkItem: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
      <a role="menuitem" {...rest}>
        {children}
      </a>
    ),
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuSeparator: () => <hr />,
    DropdownMenuTrigger,
  };
});

vi.mock('@ludy/ui/components/tabs', () => {
  const TabsCtx = createContext<{ value?: unknown; onValueChange?: ((value: unknown) => void) | undefined }>({});

  function Tabs({
    value,
    onValueChange,
    children,
    ...rest
  }: {
    value?: unknown;
    onValueChange?: (value: unknown) => void;
    children?: ReactNode;
    [key: string]: unknown;
  }) {
    return (
      <TabsCtx.Provider value={{ value, onValueChange }}>
        <div {...rest}>{children}</div>
      </TabsCtx.Provider>
    );
  }

  function TabsList({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) {
    return (
      <div role="tablist" {...rest}>
        {children}
      </div>
    );
  }

  function TabsTrigger({
    value,
    children,
    onClick,
    ...rest
  }: {
    value: unknown;
    children?: ReactNode;
    onClick?: (e: unknown) => void;
    [key: string]: unknown;
  }) {
    const ctx = useContext(TabsCtx);
    const active = ctx.value === value;
    return (
      <button
        type="button"
        role="tab"
        aria-selected={active}
        onClick={(e) => {
          onClick?.(e);
          ctx.onValueChange?.(value);
        }}
        {...rest}
      >
        {children}
      </button>
    );
  }

  return {
    Tabs,
    TabsList,
    TabsTrigger,
    TabsContent: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
      <div role="tabpanel" {...rest}>
        {children}
      </div>
    ),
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

  function SheetTrigger({
    render,
    children,
    ...rest
  }: {
    render?: ReactElement<Record<string, unknown>>;
    children?: ReactNode;
    [key: string]: unknown;
  }) {
    const { open, setOpen } = useContext(SheetCtx);
    const onClick = () => setOpen(!open);
    if (render && isValidElement(render)) return cloneElement(render, { ...rest, onClick }, children);
    return (
      <button type="button" onClick={onClick} {...rest}>
        {children}
      </button>
    );
  }

  function SheetClose({
    render,
    children,
    ...rest
  }: {
    render?: ReactElement<Record<string, unknown>>;
    children?: ReactNode;
    [key: string]: unknown;
  }) {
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

  const wrapTag =
    (tag: 'div' | 'h2' | 'p') =>
    ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => {
      if (tag === 'h2') return <h2 {...rest}>{children}</h2>;
      if (tag === 'p') return <p {...rest}>{children}</p>;
      return <div {...rest}>{children}</div>;
    };

  return {
    Sheet,
    SheetBody: wrapTag('div'),
    SheetClose,
    SheetContent,
    SheetDescription: wrapTag('p'),
    SheetFooter: wrapTag('div'),
    SheetHeader: wrapTag('div'),
    SheetTitle: wrapTag('h2'),
    SheetTrigger,
  };
});

vi.mock('@ludy/ui/components/tooltip', () => ({
  TooltipProvider: ({ children }: { children?: ReactNode }) => <>{children}</>,
  Tooltip: ({ children }: { children?: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({
    render,
    children,
    ...rest
  }: {
    render?: ReactElement<Record<string, unknown>>;
    children?: ReactNode;
    [key: string]: unknown;
  }) => {
    if (render && isValidElement(render)) {
      const renderProps = render.props as Record<string, unknown>;
      return cloneElement(
        render,
        { ...renderProps, ...rest },
        children !== undefined ? children : (renderProps.children as ReactNode),
      );
    }
    return <span {...rest}>{children}</span>;
  },
  TooltipContent: () => null,
}));

vi.mock('@ludy/ui/components/checkbox', () => ({
  Checkbox: ({
    checked,
    indeterminate,
    disabled,
    onCheckedChange,
    ...rest
  }: {
    checked?: boolean | 'indeterminate';
    indeterminate?: boolean;
    disabled?: boolean;
    onCheckedChange?: (next: boolean) => void;
    [key: string]: unknown;
  }) => (
    <button
      type="button"
      role="checkbox"
      aria-checked={indeterminate || checked === 'indeterminate' ? 'mixed' : Boolean(checked)}
      disabled={Boolean(disabled)}
      onClick={() => {
        if (!disabled) onCheckedChange?.(!checked);
      }}
      {...rest}
    />
  ),
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
const { renderToStaticMarkup } = await import('react-dom/server');
await bootstrapDom.teardownScopedDom();

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    useParams: () => ({
      slug: rpcControls.currentOrg ?? 'demo-org',
      id: '00000000-0000-4000-8000-000000000001',
    }),
    useNavigate: () => () => Promise.resolve(),
    useLocation: () => ({
      pathname: `/${rpcControls.currentOrg ?? 'demo-org'}/projects/00000000-0000-4000-8000-000000000001`,
      searchStr: '',
    }),
    Link: ({ children, to, ...rest }: { children?: ReactNode; to?: string } & Record<string, unknown>) =>
      createElement('a', { href: to ?? '#', ...rest }, children),
  };
});

const { runViewTransition, taskViewTransitionName } = await import('../src/lib/view-transition.ts');
const {
  applyOptimisticTaskCreate,
  applyOptimisticTaskFieldPatch,
  applyOptimisticTaskRemove,
  beginProjectBoardWave,
  endProjectBoardWave,
  finishOptimisticTaskCreate,
  finishOptimisticTaskFieldPatch,
  finishOptimisticTaskRemove,
  isOptimisticTaskPending,
  readLatestTaskRevision,
  reconcileOptimisticTaskCreate,
  rollbackOptimisticTaskFieldPatch,
  rollbackOptimisticTaskRemove,
  updateOptimisticTaskRevision,
} = await import('../src/lib/project-optimistic.ts');
const { DEFAULT_PROJECT_DISPLAY_PREFS } = await import('../src/lib/project-display-prefs.ts');
const {
  InlineAssigneeEditor,
  InlineDueDateEditor,
  InlineMilestoneEditor,
  InlinePriorityEditor,
} = await import('../src/components/project-inline-meta-editors.tsx');
const { ProjectBoardView } = await import('../src/components/project-board.tsx');
const { ProjectSpreadsheetView } = await import('../src/components/projects/project-spreadsheet-view.tsx');
const { ProjectCalendarView } = await import('../src/components/projects/project-calendar-view.tsx');
const { ProjectDetailView } = await import('../src/routes/projects.tsx');

const PROJECT_ID = '00000000-0000-4000-8000-000000000001';
const SEAT_MINH: ProjectSeat = {
  id: '00000000-0000-4000-8000-000000000011',
  title: 'Kỹ sư Frontend',
  status: 'active',
  onProject: true,
  holder: { type: 'user', userId: 'u-1', displayName: 'Minh', email: 'minh@example.com' },
};
const SEAT_ALT: ProjectSeat = {
  id: '00000000-0000-4000-8000-000000000012',
  title: 'Thiết kế sản phẩm',
  status: 'active',
  onProject: true,
  holder: { type: 'user', userId: 'u-2', displayName: 'Lan', email: 'lan@example.com' },
};
const MILESTONE_V1: ProjectMilestone = {
  id: '00000000-0000-4000-8000-000000000201',
  projectId: PROJECT_ID,
  name: 'Mốc v1',
  description: null,
  status: 'open',
  targetOn: '2026-12-20',
  sortKey: 'a0',
  taskCount: 1,
  doneTaskCount: 0,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};
const MILESTONE_V2: ProjectMilestone = {
  id: '00000000-0000-4000-8000-000000000202',
  projectId: PROJECT_ID,
  name: 'Mốc v2',
  description: null,
  status: 'open',
  targetOn: '2026-12-30',
  sortKey: 'a1',
  taskCount: 0,
  doneTaskCount: 0,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};
const COL_TODO: ProjectColumn = {
  id: '00000000-0000-4000-8000-000000000301',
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
  id: '00000000-0000-4000-8000-000000000302',
  projectId: PROJECT_ID,
  name: 'Đang làm',
  taskStatus: 'in_progress',
  color: 'primary',
  wipLimit: null,
  sortKey: 'a1',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

function makeTask(overrides: Partial<ProjectTaskCard> = {}): ProjectTaskCard {
  return {
    id: '00000000-0000-4000-8000-000000000101',
    title: 'Hoàn thiện kéo thả Kanban',
    description: null,
    status: 'todo',
    columnId: null,
    assigneePositionId: SEAT_MINH.id,
    due: null,
    startOn: null,
    revision: 1,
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
    taskKey: 'LUD-22',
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

function makeBoard(tasks: ProjectTaskCard[]): ProjectBoard {
  return {
    project: {
      id: PROJECT_ID,
      name: 'Wave 22 Motion',
      description: 'View Transitions & Optimistic Kanban',
      ownerUserId: 'u-1',
      ownerName: 'Minh',
      status: 'active',
      visibility: 'org',
      canManage: true,
      canWrite: true,
      cyclesEnabled: false,
      pointsEnabled: false,
      githubEnabled: true,
      taskKeyPrefix: 'LUD',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
    members: [{ userId: 'u-1', role: 'owner', displayName: 'Minh', email: null, onProject: true }],
    seats: [SEAT_MINH, SEAT_ALT],
    isTeamOrg: true,
    viewerHasSeat: true,
    tasks,
    columns: [],
    milestones: [MILESTONE_V1, MILESTONE_V2],
    labels: [],
    issueTemplates: [
      {
        id: 'tpl-bug',
        projectId: PROJECT_ID,
        name: 'Báo lỗi chuẩn',
        titlePrefix: '[Bug] ',
        issueType: 'bug',
        defaultPriority: 'high',
        bodyTemplate: 'Các bước tái hiện:',
        defaultLabelIds: [],
        sortKey: 'a0',
        createdBy: 'u-1',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    ],
    customFields: [],
    goalsEnabled: false,
    totalVisible: tasks.length,
    hiddenByEntityCount: 0,
    truncated: false,
  };
}

const domHarness = createScopedDomHarness(() => {
  rpcControls.currentOrg = 'demo-org';
  rpcControls.toastCalls.length = 0;
  rpcControls.setMetadataQueue.length = 0;
  rpcControls.tasksUpdateQueue.length = 0;
  rpcControls.createTaskQueue.length = 0;
  rpcControls.removeTaskQueue.length = 0;
  rpcControls.setTaskDatesQueue.length = 0;
  rpcControls.setMetadataCalls.length = 0;
  rpcControls.tasksUpdateCalls.length = 0;
  rpcControls.createTaskCalls.length = 0;
  rpcControls.removeTaskCalls.length = 0;
  rpcControls.setTaskDatesCalls.length = 0;
});

function wrap(locale: 'vi' | 'en', node: ReactNode): ReactNode {
  return (
    <QueryClientProvider client={rpcControls.queryClient}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>
  );
}

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function submitForm(form: FakeDomNode): void {
  form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

function setInputValue(input: FakeDomNode, nextValue: string): void {
  if (input.tagName === 'INPUT' && input.type === '') input.type = 'text';
  fakeValueSetter?.call(input, nextValue);
  input.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
  input.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise<void>((resolve) => setTimeout(resolve, 10));
}

function isBoardDataCacheEvent(event: {
  type: string;
  query?: { queryKey?: readonly unknown[] };
  action?: { type?: string };
}): boolean {
  const key = event.query?.queryKey;
  if (!Array.isArray(key) || key[0] !== 'projects' || key[1] !== 'board') return false;
  if (event.type === 'added' || event.type === 'removed') return true;
  return (
    event.type === 'updated' &&
    (event.action?.type === 'success' || event.action?.type === 'setState')
  );
}

afterEach(async () => {
  await domHarness.teardownScopedDom();
  rpcControls.queryClient.clear();
});

describe('Wave 22 Slice 3 (#9216): runViewTransition progressive helper', () => {
  it('sanitizes taskViewTransitionName into valid CSS custom-ident strings', () => {
    expect(taskViewTransitionName('abc-123_XYZ')).toBe('project-task-abc-123_XYZ');
    const complex = taskViewTransitionName('task:with spaces & thái');
    expect(complex).toMatch(/^project-task-[a-zA-Z0-9_-]+-[a-z0-9]+$/);
    expect(taskViewTransitionName('   ')).toMatch(/^project-task-item-[a-z0-9]+$/);
  });

  it('falls back synchronously when unsupported or prefers-reduced-motion is reduce and manages focus', () => {
    let focusedCount = 0;
    let updated = 0;
    let finished = 0;
    const focusEl = { focus: () => { focusedCount += 1; }, isConnected: true };

    const unsupportedResult = runViewTransition(
      () => {
        updated += 1;
      },
      {
        doc: {},
        win: {},
        focusTarget: focusEl,
        onFinish: () => {
          finished += 1;
        },
      },
    );
    expect(unsupportedResult).toBeUndefined();
    expect(updated).toBe(1);
    expect(focusedCount).toBe(1);
    expect(finished).toBe(1);

    let startCalls = 0;
    const reducedResult = runViewTransition(
      () => {
        updated += 1;
      },
      {
        doc: {
          startViewTransition: () => {
            startCalls += 1;
            return undefined;
          },
        },
        win: {
          matchMedia: () => ({ matches: true }),
        },
        focusTarget: () => focusEl,
      },
    );
    expect(reducedResult).toBeUndefined();
    expect(startCalls).toBe(0);
    expect(updated).toBe(2);
    expect(focusedCount).toBe(2);
  });

  it('tags deduplicated [data-vt-task-id] nodes, wraps updates, and cleans up safely on finish & errors', async () => {
    const body = domHarness.installScopedDom();
    const card1 = new FakeDomNode(1, 'li');
    card1.setAttribute('data-vt-task-id', 't-1');
    const card1Dup = new FakeDomNode(1, 'li');
    card1Dup.setAttribute('data-vt-task-id', 't-1');
    const card2 = new FakeDomNode(1, 'li');
    card2.setAttribute('data-vt-task-id', 't-2');
    body.appendChild(card1);
    body.appendChild(card1Dup);
    body.appendChild(card2);

    const styleOps: Array<{ node: FakeDomNode; op: string; name: string; val?: string }> = [];
    for (const node of [card1, card1Dup, card2]) {
      node.style.setProperty = (name: string, val: string) => {
        styleOps.push({ node, op: 'set', name, val });
      };
      node.style.removeProperty = (name: string) => {
        styleOps.push({ node, op: 'remove', name });
        return '';
      };
    }

    const finishedDeferred = createDeferred<void>();
    const transitionMock = {
      ready: Promise.reject(Object.assign(new Error('skipped'), { name: 'AbortError' })),
      updateCallbackDone: Promise.resolve(),
      finished: finishedDeferred.promise,
      skipTransition: vi.fn(),
    };

    let ranUpdate = false;
    const vt = runViewTransition(
      () => {
        ranUpdate = true;
      },
      {
        doc: {
          documentElement: body,
          startViewTransition: (cb: () => void) => {
            cb();
            return transitionMock;
          },
        },
        win: { matchMedia: () => ({ matches: false }) },
        focusTarget: card2,
      },
    );

    expect(vt).toBe(transitionMock);
    expect(ranUpdate).toBe(true);
    expect(card1.style.viewTransitionName).toBe('project-task-t-1');
    // Duplicate task id must not receive a duplicate viewTransitionName.
    expect(card1Dup.style.viewTransitionName).toBeUndefined();
    expect(card2.style.viewTransitionName).toBe('project-task-t-2');
    expect(styleOps.some((op) => op.node === card1 && op.op === 'set' && op.name === 'view-transition-class' && op.val === 'vt-card')).toBe(true);
    expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBe(card2);

    finishedDeferred.resolve();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(card1.style.viewTransitionName).toBe('');
    expect(card2.style.viewTransitionName).toBe('');

    // InvalidStateError from startViewTransition falls back cleanly to update().
    let fallbackRan = 0;
    const thrown = runViewTransition(
      () => {
        fallbackRan += 1;
      },
      {
        doc: {
          documentElement: body,
          startViewTransition: () => {
            throw Object.assign(new Error('Transition interrupted'), { name: 'InvalidStateError' });
          },
        },
        win: { matchMedia: () => ({ matches: false }) },
      },
    );
    expect(thrown).toBeUndefined();
    expect(fallbackRan).toBe(1);
    expect(card1.style.viewTransitionName).toBe('');
  });
});

describe('Wave 22 Slice 3 (#9216): 0ms Optimistic UI & Rollback for Inline Editors and Create/Remove', () => {
  it('optimistically updates Priority, Assignee, Milestone & Due Date at 0ms, chains revisions, and rolls back failed field independently', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const task = makeTask();
    const boardKey = ['projects', 'board', { projectId: PROJECT_ID }];
    rpcControls.queryClient.setQueryData(boardKey, makeBoard([task]));

    function Harness() {
      const [, setTick] = useState(0);
      useEffect(() => {
        const unsubscribe = rpcControls.queryClient.getQueryCache().subscribe((event) => {
          if (isBoardDataCacheEvent(event)) {
            setTick((n) => n + 1);
          }
        });
        return unsubscribe;
      }, []);
      const board = rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey);
      const currentTask = board?.tasks[0] ?? task;
      return (
        <div>
          <InlinePriorityEditor task={currentTask} projectId={PROJECT_ID} canEdit />
          <InlineAssigneeEditor task={currentTask} projectId={PROJECT_ID} seats={[SEAT_MINH, SEAT_ALT]} canEdit />
          <InlineMilestoneEditor
            task={currentTask}
            projectId={PROJECT_ID}
            milestones={[MILESTONE_V1, MILESTONE_V2]}
            canEdit
          />
          <InlineDueDateEditor task={currentTask} projectId={PROJECT_ID} canEdit />
        </div>
      );
    }

    await act(async () => {
      root.render(wrap('vi', <Harness />));
    });

    const priorityDeferred = createDeferred<unknown>();
    const assigneeDeferred = createDeferred<unknown>();
    const milestoneDeferred = createDeferred<unknown>();
    const dueDeferred = createDeferred<unknown>();

    rpcControls.setMetadataQueue.push(
      () => priorityDeferred.promise,
      () => milestoneDeferred.promise,
    );
    rpcControls.tasksUpdateQueue.push(
      () => assigneeDeferred.promise,
      () => dueDeferred.promise,
    );

    // 1) Optimistic Priority (0ms) - also keep trigger enabled while pending.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="task-priority-badge"]')!);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="inline-priority-option-urgent"]')!);
    });
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.priority).toBe('urgent');
    expect(container.querySelector('[data-testid="task-priority-badge"]')!.disabled).toBe(false);

    // 2) Concurrent Optimistic Assignee + Milestone + Due Date at 0ms.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="task-assignee-chip"]')!);
    });
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="inline-assignee-option-${SEAT_ALT.id}"]`)!);
    });
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.assigneePositionId).toBe(SEAT_ALT.id);

    await act(async () => {
      clickNode(container.querySelector('[data-testid="task-milestone-badge"]')!);
    });
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="inline-milestone-option-${MILESTONE_V2.id}"]`)!);
    });
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.milestoneId).toBe(MILESTONE_V2.id);
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.milestoneName).toBe('Mốc v2');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="task-due-badge"]')!);
    });
    const dueInput = container.querySelector('[data-testid="inline-due-input"]')!;
    await act(async () => {
      setInputValue(dueInput, '2027-03-15');
    });
    await act(async () => {
      submitForm(dueInput.closest('form')!);
    });
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.due).toContain('2027-03-15');

    // Priority fails while Assignee succeeds with revision=2 -> ONLY Priority rolls back, revision chains cleanly to Due.
    await act(async () => {
      priorityDeferred.reject(new Error('priority write rejected'));
      assigneeDeferred.resolve({ taskId: task.id, revision: 2 });
      milestoneDeferred.resolve({
        projectId: PROJECT_ID,
        taskId: task.id,
        priority: 'none',
        issueType: 'task',
        milestoneId: MILESTONE_V2.id,
        labels: [],
      });
      await flushAsync();
    });

    const midBoard = rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)!;
    expect(midBoard.tasks[0]?.priority).toBe('none');
    expect(midBoard.tasks[0]?.assigneePositionId).toBe(SEAT_ALT.id);
    expect(midBoard.tasks[0]?.milestoneId).toBe(MILESTONE_V2.id);
    expect(midBoard.tasks[0]?.milestoneName).toBe('Mốc v2');
    expect(rpcControls.toastCalls.some((c) => c.kind === 'error' && String(c.message).includes('priority write rejected'))).toBe(true);

    // Chained Due Date update must see expectedRevision: 2 (from Assignee response) once serialized queue drains!
    await act(async () => {
      dueDeferred.resolve({ taskId: task.id, revision: 3 });
      await flushAsync();
    });

    expect(rpcControls.tasksUpdateCalls[1]?.expectedRevision).toBe(2);
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.revision).toBe(3);

    // 3) Same-field concurrent edits: Priority 'high' succeeds while 'urgent' fails -> rolls back to 'high' (never flashes 'none').
    const priHighDef = createDeferred<unknown>();
    const priUrgentDef = createDeferred<unknown>();
    rpcControls.setMetadataQueue.push(
      () => priHighDef.promise,
      () => priUrgentDef.promise,
    );
    await act(async () => {
      clickNode(container.querySelector('[data-testid="task-priority-badge"]')!);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="inline-priority-option-high"]')!);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="task-priority-badge"]')!);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="inline-priority-option-urgent"]')!);
    });
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.priority).toBe('urgent');
    await act(async () => {
      priHighDef.resolve({
        projectId: PROJECT_ID,
        taskId: task.id,
        priority: 'high',
        issueType: 'task',
        milestoneId: MILESTONE_V2.id,
        labels: [],
      });
      await flushAsync();
    });
    await act(async () => {
      priUrgentDef.reject(new Error('urgent denied'));
      await flushAsync();
    });
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.priority).toBe('high');

    // 4) Direct consecutive tasks.update edits (Due Date right after Assignee with revision=5) propagate revision=5 synchronously before next queued RPC.
    const directDue1 = createDeferred<unknown>();
    const directDue2 = createDeferred<unknown>();
    const prevTasksUpdateCount = rpcControls.tasksUpdateCalls.length;
    rpcControls.tasksUpdateQueue.push(
      () => directDue1.promise,
      () => directDue2.promise,
    );
    await act(async () => {
      clickNode(container.querySelector('[data-testid="task-assignee-chip"]')!);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="inline-assignee-option-unassigned"]')!);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="task-due-badge"]')!);
    });
    const dueInputNext = container.querySelector('[data-testid="inline-due-input"]')!;
    await act(async () => {
      setInputValue(dueInputNext, '2027-08-01');
    });
    await act(async () => {
      submitForm(dueInputNext.closest('form')!);
    });
    await act(async () => {
      directDue1.resolve({ taskId: task.id, revision: 5 });
      await flushAsync();
    });
    await act(async () => {
      directDue2.resolve({ taskId: task.id, revision: 6 });
      await flushAsync();
    });
    expect(rpcControls.tasksUpdateCalls[prevTasksUpdateCount + 1]?.expectedRevision).toBe(5);
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.revision).toBe(6);
  });

  it('optimistically creates & removes tasks at 0ms in ProjectDetailView, reconciles IDs, rolls back errors, and invokes View Transitions on view switches', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const startTransitionSpy = vi.fn((cb: () => void) => {
      cb();
      return {
        ready: Promise.resolve(),
        updateCallbackDone: Promise.resolve(),
        finished: Promise.resolve(),
        skipTransition: () => undefined,
      };
    });
    (globalThis.document as unknown as { startViewTransition?: unknown }).startViewTransition = startTransitionSpy;
    const savedMatchMedia = (globalThis as Record<string, unknown>).matchMedia;
    (globalThis as Record<string, unknown>).matchMedia = () => ({ matches: false });

    try {
      const existingTask = makeTask();
      const boardKey = ['projects', 'board', { projectId: PROJECT_ID }];
      rpcControls.queryClient.setQueryData(boardKey, makeBoard([existingTask]));

      await act(async () => {
        root.render(wrap('vi', <ProjectDetailView initialView="board" />));
      });

      // Switch Board -> List via view toggle triggers View Transition.
      await act(async () => {
        clickNode(container.querySelector('[data-testid="view-toggle-list"]')!);
      });
      expect(startTransitionSpy).toHaveBeenCalled();
      expect(container.querySelector('[data-testid="project-list"]')).not.toBeNull();

      // Switch back to Board for create & remove tests.
      await act(async () => {
        clickNode(container.querySelector('[data-testid="view-toggle-board"]')!);
      });
      expect(container.querySelector('[data-testid="project-board"]')).not.toBeNull();

      // Test 0ms createTask + server taskId reconciliation via header Add dialog.
      const createSuccessDeferred = createDeferred<unknown>();
      rpcControls.createTaskQueue.push(() => createSuccessDeferred.promise);

      await act(async () => {
        clickNode(container.querySelector('[data-testid="project-header-add-task-button"]')!);
      });
      const addDialog = container.querySelector('[data-testid="project-header-add-task-dialog"]')!;
      const titleInput = addDialog.querySelector('[data-testid="project-header-add-task-title"]')!;
      await act(async () => {
        setInputValue(titleInput, 'Nhiệm vụ 0ms mới');
      });
      await act(async () => {
        submitForm(addDialog.querySelector('form')!);
      });

      // Card is visible on board at 0ms while createTask RPC is still pending, with writes locked until server taskId reconciles.
      expect(rpcControls.createTaskCalls).toHaveLength(1);
      expect(container.querySelectorAll('[data-testid="project-task-card"]')).toHaveLength(2);
      const optimisticCards = container.querySelectorAll('[data-testid="project-task-card"]');
      const pendingCard = optimisticCards.find((c) => c.textContent.includes('Nhiệm vụ 0ms mới'))!;
      expect(pendingCard).toBeDefined();
      expect(pendingCard.getAttribute('data-pending-create')).toBe('true');
      expect(pendingCard.getAttribute('draggable')).toBe('false');
      expect(pendingCard.querySelector('[data-testid="task-bulk-select"]')!.disabled).toBe(true);
      expect(pendingCard.querySelector('[data-testid="task-assignee-chip"]')!.tagName).toBe('SPAN');
      expect(pendingCard.querySelector('[data-testid="task-priority-badge"]')).toBeNull();
      const prevRemoveCount = rpcControls.removeTaskCalls.length;
      await act(async () => {
        clickNode(pendingCard.querySelector('[data-testid="task-card-menu-trigger"]')!);
      });
      const pendingMenu = pendingCard.querySelector('[data-testid="task-card-menu-content"]')!;
      expect(pendingMenu.querySelector('[data-testid="card-move-status-option-in_progress"]')!.disabled).toBe(true);
      expect(pendingMenu.querySelector('[data-testid="task-menu-remove-item"]')!.disabled).toBe(true);
      expect(rpcControls.removeTaskCalls).toHaveLength(prevRemoveCount);
      await act(async () => {
        clickNode(pendingCard.querySelector('[data-testid="task-card-menu-trigger"]')!);
      });

      await act(async () => {
        createSuccessDeferred.resolve({ projectId: PROJECT_ID, taskId: 'created-real-999' });
        await flushAsync();
      });

      expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks.some((t) => t.id === 'created-real-999')).toBe(true);
      const reconciledCard = container.querySelector('[data-task-id="created-real-999"]')!;
      expect(reconciledCard.getAttribute('data-pending-create')).toBeNull();
      expect(reconciledCard.getAttribute('draggable')).toBe('true');
      expect(reconciledCard.querySelector('[data-testid="task-bulk-select"]')!.disabled).toBe(false);
      expect(reconciledCard.querySelector('[data-testid="task-assignee-chip"]')!.tagName).toBe('BUTTON');

      // Test createTask error rollback & toast.
      const createFailDeferred = createDeferred<unknown>();
      rpcControls.createTaskQueue.push(() => createFailDeferred.promise);
      await act(async () => {
        clickNode(container.querySelector('[data-testid="project-header-add-task-button"]')!);
      });
      const failDialog = container.querySelector('[data-testid="project-header-add-task-dialog"]')!;
      await act(async () => {
        setInputValue(failDialog.querySelector('[data-testid="project-header-add-task-title"]')!, 'Sẽ rollback');
      });
      await act(async () => {
        submitForm(failDialog.querySelector('form')!);
      });
      expect(container.querySelectorAll('[data-testid="project-task-card"]')).toHaveLength(3);

      await act(async () => {
        createFailDeferred.reject(new Error('create failed'));
        await flushAsync();
      });
      expect(container.querySelectorAll('[data-testid="project-task-card"]')).toHaveLength(2);
      expect(rpcControls.toastCalls.some((c) => c.kind === 'error' && String(c.message).includes('create failed'))).toBe(true);

      // Test 0ms removeTask + rollback on error.
      const removeFailDeferred = createDeferred<unknown>();
      rpcControls.removeTaskQueue.push(() => removeFailDeferred.promise);
      const firstCard = container.querySelectorAll('[data-testid="project-task-card"]')[0]!;
      await act(async () => {
        clickNode(firstCard.querySelector('[data-testid="task-card-menu-trigger"]')!);
      });
      await act(async () => {
        clickNode(container.querySelector('[data-testid="task-menu-remove-item"]')!);
      });
      const confirmLabel = catalog('vi').projects.task.removeConfirmBtn;
      const dialogButtons = container
        .querySelectorAll('[role="dialog"]')
        .flatMap((dlg) => dlg.querySelectorAll('button'));
      const confirmBtn =
        dialogButtons.find((btn) => btn.textContent.includes(confirmLabel)) ??
        dialogButtons[dialogButtons.length - 1]!;
      await act(async () => {
        clickNode(confirmBtn);
      });

      // Removed immediately at 0ms while pending!
      expect(container.querySelectorAll('[data-testid="project-task-card"]')).toHaveLength(1);

      await act(async () => {
        removeFailDeferred.reject(new Error('remove denied'));
        await flushAsync();
      });

      // Restored cleanly on rollback + error toast!
      expect(container.querySelectorAll('[data-testid="project-task-card"]')).toHaveLength(2);
      expect(rpcControls.toastCalls.some((c) => c.kind === 'error' && String(c.message).includes('remove denied'))).toBe(true);

      // Verify async startViewTransition settling before updateCallback does NOT leak waveDepth.
      let pendingFrameCb: (() => void) | null = null;
      (globalThis.document as unknown as { startViewTransition?: unknown }).startViewTransition = (cb: () => void) => {
        pendingFrameCb = cb;
        return {
          ready: Promise.resolve(),
          updateCallbackDone: Promise.resolve(),
          finished: Promise.resolve(),
          skipTransition: () => undefined,
        };
      };
      const invalidateSpy = vi.spyOn(rpcControls.queryClient, 'invalidateQueries');
      invalidateSpy.mockClear();

      await act(async () => {
        clickNode(container.querySelector('[data-testid="project-header-add-task-button"]')!);
      });
      const asyncDialog = container.querySelector('[data-testid="project-header-add-task-dialog"]')!;
      await act(async () => {
        setInputValue(asyncDialog.querySelector('[data-testid="project-header-add-task-title"]')!, 'Async VT fast settle');
      });
      await act(async () => {
        submitForm(asyncDialog.querySelector('form')!);
        await flushAsync();
      });
      // Mutation settled BEFORE animation frame invoked pendingFrameCb: invalidateQueries fired cleanly & delayed frame skips duplicate apply!
      expect(invalidateSpy).toHaveBeenCalled();
      invalidateSpy.mockClear();
      await act(async () => {
        pendingFrameCb?.();
      });
      // Run one more task create synchronously after -> waveDepth must NOT be stuck > 0, so invalidateQueries still fires!
      (globalThis.document as unknown as { startViewTransition?: unknown }).startViewTransition = startTransitionSpy;
      await act(async () => {
        clickNode(container.querySelector('[data-testid="project-header-add-task-button"]')!);
      });
      const afterDialog = container.querySelector('[data-testid="project-header-add-task-dialog"]')!;
      await act(async () => {
        setInputValue(afterDialog.querySelector('[data-testid="project-header-add-task-title"]')!, 'After async VT wave');
      });
      await act(async () => {
        submitForm(afterDialog.querySelector('form')!);
        await flushAsync();
      });
      expect(invalidateSpy).toHaveBeenCalled();
      invalidateSpy.mockRestore();
    } finally {
      if (savedMatchMedia !== undefined) {
        (globalThis as Record<string, unknown>).matchMedia = savedMatchMedia;
      } else {
        delete (globalThis as Record<string, unknown>).matchMedia;
      }
    }
  });
});

describe('Wave 22 Slice 3 (#9216): Popover pickers, Drag-lift & Column isolation', () => {
  it('replaces all raw <select> controls on Board/QuickAdd/List with accessible keyboard-navigable Popover pickers', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const parent = makeTask({ id: 'p-1', title: 'Parent task', subIssueCount: 1 });
    const child = makeTask({ id: 'c-1', title: 'Child task', parentTaskId: 'p-1' });
    const createdPayloads: Array<Record<string, unknown>> = [];

    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectBoardView
            slug="demo-org"
            projectId={PROJECT_ID}
            view="board"
            tasks={[parent, child]}
            seats={[SEAT_MINH, SEAT_ALT]}
            milestones={[MILESTONE_V1, MILESTONE_V2]}
            issueTemplates={[
              {
                id: 'tpl-1',
                projectId: PROJECT_ID,
                name: 'Mẫu Bug',
                titlePrefix: '[Bug] ',
                issueType: 'bug',
                defaultPriority: 'urgent',
                bodyTemplate: null,
                defaultLabelIds: [],
                sortKey: 'a0',
                createdBy: 'u-1',
                createdAt: '2026-12-01T00:00:00.000Z',
                updatedAt: '2026-12-01T00:00:00.000Z',
              },
            ]}
            canEdit
            includeCancelled={false}
            creatingTask={false}
            onMoveStatus={() => undefined}
            onCreateTask={(input, done) => {
              createdPayloads.push(input);
              done();
            }}
            onEditTask={() => undefined}
            onRemoveTask={() => undefined}
          />,
        ),
      );
    });

    // Zero raw <select> elements in Board mode (even with QuickAdd expanded!).
    await act(async () => {
      clickNode(container.querySelector('[data-testid="quick-add-todo"]')!);
    });
    const quickForm = container.querySelector('[data-testid="quick-add-form-todo"]')!;
    const showMoreLabel = catalog('vi').projects.board.quickAddDue;
    const toggleMoreBtn = quickForm
      .querySelectorAll('button')
      .find((b) => b.getAttribute('aria-expanded') === 'false' && b.textContent.includes(showMoreLabel))!;
    await act(async () => {
      clickNode(toggleMoreBtn);
    });
    expect(container.querySelectorAll('select')).toHaveLength(0);
    expect(quickForm.querySelector('[data-testid="quick-add-template-select"]')).not.toBeNull();
    expect(quickForm.querySelector('[data-testid="quick-add-assignee-picker"]')).not.toBeNull();
    expect(quickForm.querySelector('[data-testid="quick-add-priority-picker"]')).not.toBeNull();
    expect(quickForm.querySelector('[data-testid="quick-add-issue-type-picker"]')).not.toBeNull();
    expect(quickForm.querySelector('[data-testid="quick-add-milestone-picker"]')).not.toBeNull();

    // Verify Popover triggers exist & keyboard Escape closes Popover WITHOUT closing QuickAdd form.
    const priorityTrigger = quickForm.querySelector('[data-testid="quick-add-priority-picker"]')!;
    await act(async () => {
      clickNode(priorityTrigger);
    });
    const priorityPopover = container.querySelector('[data-testid="quick-add-priority-popover"]')!;
    expect(priorityPopover).not.toBeNull();

    // ArrowDown moves focus to first/next option, Escape closes popover leaving quickForm mounted & returning focus.
    await act(async () => {
      priorityPopover.dispatchEvent({ type: 'keydown', key: 'ArrowDown', bubbles: true, cancelable: true });
    });
    expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBe(
      priorityPopover.querySelector('button'),
    );
    await act(async () => {
      priorityPopover.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true, cancelable: true });
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(container.querySelector('[data-testid="quick-add-priority-popover"]')).toBeNull();
    expect(container.querySelector('[data-testid="quick-add-form-todo"]')).not.toBeNull();
    expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBe(priorityTrigger);

    // Trigger-focused Escape while open also closes Popover without dismissing QuickAdd form.
    await act(async () => {
      clickNode(priorityTrigger);
    });
    expect(container.querySelector('[data-testid="quick-add-priority-popover"]')).not.toBeNull();
    await act(async () => {
      priorityTrigger.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true, cancelable: true });
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(container.querySelector('[data-testid="quick-add-priority-popover"]')).toBeNull();
    expect(container.querySelector('[data-testid="quick-add-form-todo"]')).not.toBeNull();

    // Select Priority via Popover option & verify List mode also has zero <select>.
    await act(async () => {
      clickNode(priorityTrigger);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="quick-add-priority-option-high"]')!);
    });
    await act(async () => {
      setInputValue(quickForm.querySelector('input[required]')!, 'QuickAdd Popover Task');
    });
    await act(async () => {
      submitForm(quickForm);
    });
    expect(createdPayloads[0]?.priority).toBe('high');

    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectBoardView
            slug="demo-org"
            projectId={PROJECT_ID}
            view="list"
            tasks={[parent, child]}
            seats={[SEAT_MINH]}
            milestones={[MILESTONE_V1]}
            canEdit
            includeCancelled={false}
            creatingTask={false}
            onMoveStatus={() => undefined}
            onCreateTask={() => undefined}
            onEditTask={() => undefined}
            onRemoveTask={() => undefined}
          />,
        ),
      );
    });
    expect(container.querySelectorAll('select')).toHaveLength(0);
    expect(container.querySelector('[data-testid="list-sub-issues-mode-select"]')).not.toBeNull();
  });

  it('applies vt-card, tactile drag-lift without wide shadow + border conflict, and column content-visibility CSS rules', async () => {
    const task = makeTask();
    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBoardView
          slug="demo-org"
          projectId={PROJECT_ID}
          view="board"
          tasks={[task]}
          seats={[SEAT_MINH]}
          columns={[COL_TODO, COL_DEV]}
          canEdit
          includeCancelled={false}
          creatingTask={false}
          onMoveStatus={() => undefined}
          onCreateTask={() => undefined}
          onEditTask={() => undefined}
          onRemoveTask={() => undefined}
        />,
      ),
    );
    expect(html).toContain('vt-card');
    expect(html).toContain(`data-vt-task-id="${task.id}"`);
    expect(html).toContain('project-board-column');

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
            projectId={PROJECT_ID}
            view="board"
            tasks={[task]}
            seats={[SEAT_MINH]}
            columns={[COL_TODO, COL_DEV]}
            canEdit
            includeCancelled={false}
            creatingTask={false}
            onMoveStatus={() => undefined}
            onCreateTask={() => undefined}
            onEditTask={() => undefined}
            onRemoveTask={() => undefined}
          />,
        ),
      );
    });

    const card = container.querySelector('[data-testid="project-task-card"]')!;
    const targetCol = container.querySelectorAll('[data-testid="project-column"]')[1]!;
    await act(async () => {
      card.dispatchEvent({
        type: 'dragstart',
        bubbles: true,
        cancelable: true,
        dataTransfer: { effectAllowed: '', setData: () => undefined },
      });
    });
    expect(card.getAttribute('data-dragging')).toBe('true');
    expect(card.className).toContain('motion-safe:rotate-1');
    expect(card.className).toContain('shadow-sm');
    expect(card.className).not.toMatch(/\bshadow-(?:md|lg|xl|2xl)\b/);

    await act(async () => {
      targetCol.dispatchEvent({ type: 'dragover', bubbles: true, cancelable: true });
    });
    expect(targetCol.getAttribute('data-drop-over')).toBe('true');
    expect(targetCol.className).toContain('border-primary');

    // Verify CSS containment & @supports fallback rules exist cleanly in projects-motion.css.
    const testDir = dirname(fileURLToPath(import.meta.url));
    const cssText = readFileSync(resolve(testDir, '../src/styles/projects-motion.css'), 'utf8');
    expect(cssText).toContain('.vt-card');
    expect(cssText).toContain('view-transition-class: vt-card');
    expect(cssText).toContain('content-visibility: auto');
    expect(cssText).toContain('contain-intrinsic-size: auto 280px auto 520px');
    expect(cssText).toContain('@supports not (content-visibility: auto)');
    expect(cssText).toContain('contain: layout style paint');
  });

  it('locks tempId writes across List, Table, Calendar, drag-hover/adjacent-reorder anchors, and missing serverTaskId settle', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const saved = makeTask({
      id: 'persisted-1',
      title: 'Việc đã lưu',
      status: 'todo',
      due: '2026-12-16T16:59:00.000Z',
    });
    const otherColSaved = makeTask({
      id: 'persisted-2',
      title: 'Việc đang làm',
      status: 'in_progress',
      due: '2026-12-17T16:59:00.000Z',
    });
    const boardKey = ['projects', 'board', { projectId: PROJECT_ID }];
    rpcControls.queryClient.setQueryData(boardKey, makeBoard([saved, otherColSaved]));

    // 1) In-flight create keeps tempId write-locked even if reconcile receives undefined serverTaskId.
    const createdCtx = applyOptimisticTaskCreate(rpcControls.queryClient, {
      projectId: PROJECT_ID,
      title: 'Việc đang tạo',
      assigneePositionId: null,
      status: 'todo',
      due: '2026-12-16T16:59:00.000Z',
      beginWave: false,
    });
    expect(isOptimisticTaskPending(rpcControls.queryClient, createdCtx.tempId)).toBe(true);
    reconcileOptimisticTaskCreate(rpcControls.queryClient, createdCtx, undefined);
    expect(isOptimisticTaskPending(rpcControls.queryClient, createdCtx.tempId)).toBe(true);

    const boardTasks = rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)!.tasks;

    // 2) List view locks tempId row and disables adjacent move-task-down pointing at tempId.
    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectBoardView
            slug="demo-org"
            projectId={PROJECT_ID}
            view="list"
            tasks={boardTasks}
            seats={[SEAT_MINH]}
            milestones={[MILESTONE_V1]}
            displayPrefs={{ ...DEFAULT_PROJECT_DISPLAY_PREFS, groupBy: 'none' }}
            canEdit
            includeCancelled={false}
            creatingTask={false}
            onToggleTaskSelect={() => undefined}
            onMoveStatus={() => undefined}
            onReorderTask={() => undefined}
            onCreateTask={() => undefined}
            onEditTask={() => undefined}
            onRemoveTask={() => undefined}
          />,
        ),
      );
    });
    const pendingListRow = container.querySelector(`[data-task-id="${createdCtx.tempId}"]`)!;
    const savedListRow = container.querySelector(`[data-task-id="${saved.id}"]`)!;
    expect(pendingListRow.getAttribute('data-pending-create')).toBe('true');
    expect(pendingListRow.querySelector('[data-testid="task-bulk-select"]')!.disabled).toBe(true);
    expect(pendingListRow.querySelector('[data-testid="list-row-status-trigger"]')!.disabled).toBe(true);
    // In flat todo-sorted list (`persisted-1`, `persisted-2`, `tempId`): `persisted-2`'s `next` is `tempId`, so move-task-down is disabled.
    const otherListRow = container.querySelector(`[data-task-id="${otherColSaved.id}"]`)!;
    expect(savedListRow.querySelector('[data-testid="move-task-down"]')!.disabled).toBe(false);
    expect(otherListRow.querySelector('[data-testid="move-task-down"]')!.disabled).toBe(true);

    // 3) Cross-column dragover on a pending card in Board view highlights column without placing a card drop ring on tempId.
    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectBoardView
            slug="demo-org"
            projectId={PROJECT_ID}
            view="board"
            tasks={boardTasks}
            seats={[SEAT_MINH]}
            milestones={[MILESTONE_V1]}
            canEdit
            includeCancelled={false}
            creatingTask={false}
            onMoveStatus={() => undefined}
            onReorderTask={() => undefined}
            onCreateTask={() => undefined}
            onEditTask={() => undefined}
            onRemoveTask={() => undefined}
          />,
        ),
      );
    });
    const otherColCard = container.querySelector(`[data-task-id="${otherColSaved.id}"]`)!;
    const pendingBoardCard = container.querySelector(`[data-task-id="${createdCtx.tempId}"]`)!;
    await act(async () => {
      otherColCard.dispatchEvent({
        type: 'dragstart',
        bubbles: true,
        cancelable: true,
        dataTransfer: { effectAllowed: '', setData: () => undefined },
      });
    });
    await act(async () => {
      pendingBoardCard.dispatchEvent({
        type: 'dragover',
        clientY: 1,
        bubbles: true,
        cancelable: true,
      });
    });
    expect(pendingBoardCard.className).not.toContain('border-t-2');
    expect(pendingBoardCard.className).not.toContain('border-b-2');
    expect(container.querySelector('[data-testid="project-column"][data-status="todo"]')!.getAttribute('data-drop-over')).toBe('true');

    // 4) Table view locks pending tempId row cells and excludes tempId from Select-All toggle.
    let selectedIds: string[] = [];
    const renderTable = (nextSelected: string[]) =>
      wrap(
        'vi',
        <ProjectSpreadsheetView
          slug="demo-org"
          projectId={PROJECT_ID}
          tasks={boardTasks}
          seats={[SEAT_MINH]}
          canEdit
          includeCancelled={false}
          creatingTask={false}
          selectedTaskIds={nextSelected}
          onToggleTaskSelect={(id) => {
            selectedIds = selectedIds.includes(id) ? selectedIds.filter((x) => x !== id) : [...selectedIds, id];
          }}
          onSelectAllTasks={(ids) => {
            selectedIds = [...ids];
          }}
          onMoveStatus={() => undefined}
          onCreateTask={() => undefined}
          onEditTask={() => undefined}
        />,
      );
    await act(async () => {
      root.render(renderTable(selectedIds));
    });
    const pendingTableRow = container.querySelector(`[data-testid="spreadsheet-row-${createdCtx.tempId}"]`)!;
    expect(pendingTableRow.getAttribute('data-pending-create')).toBe('true');
    expect(pendingTableRow.querySelector(`[data-testid="spreadsheet-title-trigger-${createdCtx.tempId}"]`)).toBeNull();
    expect(pendingTableRow.querySelector(`[data-testid="spreadsheet-open-task-${createdCtx.tempId}"]`)!.disabled).toBe(true);
    expect(pendingTableRow.querySelector('[data-testid="task-bulk-select"]')!.disabled).toBe(true);

    await act(async () => {
      clickNode(container.querySelector('[data-testid="spreadsheet-select-all"]')!);
    });
    expect(selectedIds).toEqual([saved.id, otherColSaved.id]);
    await act(async () => {
      root.render(renderTable(selectedIds));
    });
    expect(container.querySelector('[data-testid="spreadsheet-select-all"]')!.getAttribute('aria-checked')).toBe('true');
    await act(async () => {
      clickNode(container.querySelector('[data-testid="spreadsheet-select-all"]')!);
    });
    expect(selectedIds).toEqual([]);

    // 5) Calendar view locks pending tempId drag, edit, and reschedule popover triggers.
    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectCalendarView
            projectId={PROJECT_ID}
            tasks={boardTasks}
            milestones={[MILESTONE_V1]}
            seats={[SEAT_MINH]}
            displayPrefs={DEFAULT_PROJECT_DISPLAY_PREFS}
            canWrite
            savingTaskId={null}
            creatingTask={false}
            onRescheduleTask={() => undefined}
            onCreateTaskOnDate={() => undefined}
            onEditTask={() => undefined}
            todayOverride="2026-12-15"
            timeZoneOverride="Asia/Ho_Chi_Minh"
          />,
        ),
      );
    });
    const pendingCalCard = container.querySelector(`[data-testid="calendar-task-${createdCtx.tempId}"]`)!;
    expect(pendingCalCard.getAttribute('data-pending-create')).toBe('true');
    expect(pendingCalCard.getAttribute('draggable')).toBe('false');
    expect(pendingCalCard.querySelector(`[data-testid="calendar-reschedule-trigger-${createdCtx.tempId}"]`)!.disabled).toBe(true);

    // Settling without a server taskId rolls back the unreconciled ghost card & clears pendingCreateIds cleanly.
    finishOptimisticTaskCreate(rpcControls.queryClient, createdCtx);
    expect(isOptimisticTaskPending(rpcControls.queryClient, createdCtx.tempId)).toBe(false);
    expect(
      rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks.some((t) => t.id === createdCtx.tempId),
    ).toBe(false);
  });

  it('guards optimistic inline edits, queued writes, create/remove & calendar reschedule against enterOrg() org switches and cache clearing', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    rpcControls.currentOrg = 'org-a';
    const orgATask = makeTask({ id: 'shared-task-id', title: 'Task Org A', priority: 'none' });
    const orgATask2 = makeTask({ id: 'shared-task-id-2', title: 'Task Org A 2', priority: 'none' });
    const boardKey = ['projects', 'board', { projectId: PROJECT_ID }];
    rpcControls.queryClient.setQueryData(boardKey, makeBoard([orgATask, orgATask2]));

    function EditorHarness() {
      const board = rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey);
      const task1 = board?.tasks[0] ?? orgATask;
      const task2 = board?.tasks[1] ?? orgATask2;
      return (
        <div>
          <div data-testid="org-a-task-1">
            <InlinePriorityEditor task={task1} projectId={PROJECT_ID} canEdit />
          </div>
          <div data-testid="org-a-task-2">
            <InlineAssigneeEditor task={task2} projectId={PROJECT_ID} seats={[SEAT_MINH, SEAT_ALT]} canEdit />
            <InlineDueDateEditor task={task2} projectId={PROJECT_ID} canEdit />
          </div>
        </div>
      );
    }

    await act(async () => {
      root.render(wrap('vi', <EditorHarness />));
    });

    const priorityDeferred = createDeferred<unknown>();
    const assigneeDeferred = createDeferred<unknown>();
    const dueQueuedDeferred = createDeferred<unknown>();
    rpcControls.setMetadataQueue.push(() => priorityDeferred.promise);
    rpcControls.tasksUpdateQueue.push(() => assigneeDeferred.promise, () => dueQueuedDeferred.promise);

    // 1) Start optimistic Priority edit on task1 + serialized Assignee -> DueDate edits on task2 in org-a.
    const task1Scope = container.querySelector('[data-testid="org-a-task-1"]')!;
    const task2Scope = container.querySelector('[data-testid="org-a-task-2"]')!;
    await act(async () => {
      clickNode(task1Scope.querySelector('[data-testid="task-priority-badge"]')!);
    });
    await act(async () => {
      clickNode(task1Scope.querySelector('[data-testid="inline-priority-option-urgent"]')!);
    });
    await act(async () => {
      clickNode(task2Scope.querySelector('[data-testid="task-assignee-chip"]')!);
    });
    await act(async () => {
      clickNode(task2Scope.querySelector(`[data-testid="inline-assignee-option-${SEAT_ALT.id}"]`)!);
    });
    await act(async () => {
      clickNode(task2Scope.querySelector('[data-testid="task-due-badge"]')!);
    });
    const dueInput = task2Scope.querySelector('[data-testid="inline-due-input"]')!;
    await act(async () => {
      setInputValue(dueInput, '2027-09-01');
    });
    await act(async () => {
      submitForm(dueInput.closest('form')!);
    });
    expect(rpcControls.tasksUpdateCalls).toHaveLength(1);
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.priority).toBe('urgent');
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[1]?.assigneePositionId).toBe(SEAT_ALT.id);

    // 2) Simulate enterOrg('org-b'): clear shared QueryClient cache and switch active org mid-flight.
    const invalidateSpy = vi.spyOn(rpcControls.queryClient, 'invalidateQueries');
    invalidateSpy.mockClear();
    rpcControls.toastCalls.length = 0;
    await act(async () => {
      await rpcControls.queryClient.cancelQueries();
      rpcControls.queryClient.clear();
      rpcControls.currentOrg = 'org-b';
    });

    // Settle failing Priority + resolving Assignee while in org-b:
    // - cleared cache entry MUST stay undefined (never recreated by rollback/revision update!)
    // - queued second tasks.update RPC MUST abort before hitting org-b
    // - zero error toasts and zero invalidations leak into org-b
    await act(async () => {
      priorityDeferred.reject(new Error('org-a priority failure'));
      assigneeDeferred.resolve({ taskId: orgATask2.id, revision: 9 });
      await flushAsync();
    });
    expect(rpcControls.queryClient.getQueryData(boardKey)).toBeUndefined();
    expect(rpcControls.tasksUpdateCalls).toHaveLength(1);
    expect(rpcControls.toastCalls).toHaveLength(0);
    expect(invalidateSpy).not.toHaveBeenCalled();

    // 3) Same org-switch test for createTask & removeTask inside ProjectDetailView when org-b seeds new cache.
    await act(async () => {
      rpcControls.currentOrg = 'org-a';
      rpcControls.toastCalls.length = 0;
      const detailTask = makeTask({ id: 'detail-a-1', title: 'Task A Detail', priority: 'low' });
      rpcControls.queryClient.setQueryData(boardKey, makeBoard([detailTask]));
    });

    await act(async () => {
      root.render(wrap('vi', <ProjectDetailView initialView="board" />));
    });

    const createDef = createDeferred<unknown>();
    const removeDef = createDeferred<unknown>();
    rpcControls.createTaskQueue.push(() => createDef.promise);
    rpcControls.removeTaskQueue.push(() => removeDef.promise);

    await act(async () => {
      clickNode(container.querySelector('[data-testid="project-header-add-task-button"]')!);
    });
    const addDlg = container.querySelector('[data-testid="project-header-add-task-dialog"]')!;
    await act(async () => {
      setInputValue(addDlg.querySelector('[data-testid="project-header-add-task-title"]')!, 'Cross-org temp');
    });
    await act(async () => {
      submitForm(addDlg.querySelector('form')!);
    });
    const firstCard = container.querySelector('[data-testid="project-task-card"][data-task-id="detail-a-1"]')!;
    const firstCardMenu = firstCard.querySelector('[data-testid="task-card-menu-trigger"]')!;
    await act(async () => {
      clickNode(firstCardMenu);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="task-menu-remove-item"]')!);
    });
    const confirmLabel = catalog('vi').projects.task.removeConfirmBtn;
    const confirmBtn = container
      .querySelectorAll('[role="dialog"]')
      .flatMap((dlg) => dlg.querySelectorAll('button'))
      .find((b) => b.textContent.includes(confirmLabel))!;
    await act(async () => {
      clickNode(confirmBtn);
    });

    // Switch to org-b, clear cache, and populate org-b's own board under the same synthetic cache key.
    await act(async () => {
      await rpcControls.queryClient.cancelQueries();
      rpcControls.queryClient.clear();
      rpcControls.currentOrg = 'org-b';
      const orgBTask = makeTask({ id: 'detail-b-1', title: 'Task Org B Clean', priority: 'high' });
      rpcControls.queryClient.setQueryData(boardKey, makeBoard([orgBTask]));
      invalidateSpy.mockClear();
    });

    await act(async () => {
      createDef.reject(new Error('org-a create failed'));
      removeDef.reject(new Error('org-a remove failed'));
      await flushAsync();
    });

    const afterBoard = rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)!;
    expect(afterBoard.tasks.map((t) => t.id)).toEqual(['detail-b-1']);
    expect(rpcControls.toastCalls).toHaveLength(0);
    expect(invalidateSpy).not.toHaveBeenCalled();

    // 4) Calendar reschedule (onRescheduleTask) must not recreate cleared cache or leak toast after enterOrg().
    await act(async () => {
      rpcControls.currentOrg = 'org-a';
      rpcControls.toastCalls.length = 0;
      const calTask = makeTask({ id: 'detail-c-1', title: 'Unscheduled A', due: null });
      rpcControls.queryClient.setQueryData(boardKey, makeBoard([calTask]));
    });
    const setDatesDef = createDeferred<unknown>();
    rpcControls.setTaskDatesQueue.push(() => setDatesDef.promise);

    await act(async () => {
      root.render(wrap('vi', <ProjectDetailView key="cal-org-a" initialView="calendar" />));
      await flushAsync();
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="calendar-unscheduled-toggle"]')!);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="calendar-schedule-trigger-detail-c-1"]')!);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="calendar-quick-date-today"]')!);
    });
    expect(rpcControls.setTaskDatesCalls).toHaveLength(1);
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.due).not.toBeNull();

    await act(async () => {
      await rpcControls.queryClient.cancelQueries();
      rpcControls.queryClient.clear();
      rpcControls.currentOrg = 'org-b';
      invalidateSpy.mockClear();
    });

    await act(async () => {
      setDatesDef.reject(new Error('org-a reschedule failed'));
      await flushAsync();
    });
    expect(rpcControls.queryClient.getQueryData(boardKey)).toBeUndefined();
    expect(rpcControls.toastCalls).toHaveLength(0);
    expect(invalidateSpy).not.toHaveBeenCalled();

    // 5) Verify helper rollback functions never recreate cleared snapshots when cache was wiped directly.
    const orgBCleanTask = makeTask({ id: 'detail-b-2', title: 'Task B Clean', priority: 'high' });
    await act(async () => {
      rpcControls.queryClient.setQueryData(boardKey, makeBoard([orgBCleanTask]));
      const fieldCtx = applyOptimisticTaskFieldPatch(rpcControls.queryClient, {
        taskId: orgBCleanTask.id,
        projectId: PROJECT_ID,
        field: 'priority',
        patch: { priority: 'urgent' },
        originOrg: 'org-b',
      });
      const removedCtx = applyOptimisticTaskRemove(rpcControls.queryClient, {
        projectId: PROJECT_ID,
        taskId: orgBCleanTask.id,
        beginWave: false,
        originOrg: 'org-b',
      });
      rpcControls.queryClient.clear();
      rollbackOptimisticTaskFieldPatch(rpcControls.queryClient, fieldCtx);
      finishOptimisticTaskFieldPatch(rpcControls.queryClient, fieldCtx, () => undefined);
      rollbackOptimisticTaskRemove(rpcControls.queryClient, removedCtx);
    });
    expect(rpcControls.queryClient.getQueryData(boardKey)).toBeUndefined();
    invalidateSpy.mockRestore();
  });

  it('scopes waveDepth per org so an in-flight Org A wave never blocks Org B cache invalidation on drain', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    rpcControls.currentOrg = 'org-a';
    const boardKey = ['projects', 'board', { projectId: PROJECT_ID }];
    const taskA = makeTask({ id: 'wave-a-1', title: 'Wave Org A', priority: 'none' });
    rpcControls.queryClient.setQueryData(boardKey, makeBoard([taskA]));

    function WaveHarness() {
      const board = rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey);
      const currentTask = board?.tasks[0] ?? taskA;
      return <InlinePriorityEditor task={currentTask} projectId={PROJECT_ID} canEdit />;
    }

    await act(async () => {
      root.render(wrap('vi', <WaveHarness />));
    });

    const orgADef = createDeferred<unknown>();
    const orgBDef = createDeferred<unknown>();
    rpcControls.setMetadataQueue.push(() => orgADef.promise, () => orgBDef.promise);

    // Start in-flight Priority mutation in org-a.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="task-priority-badge"]')!);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="inline-priority-option-high"]')!);
    });

    // Switch via enterOrg('org-b'), seed org-b board, start and finish org-b Priority edit BEFORE org-a settles.
    const invalidateSpy = vi.spyOn(rpcControls.queryClient, 'invalidateQueries');
    invalidateSpy.mockClear();
    const taskB = makeTask({ id: 'wave-b-1', title: 'Wave Org B', priority: 'none' });
    await act(async () => {
      await rpcControls.queryClient.cancelQueries();
      rpcControls.queryClient.clear();
      rpcControls.currentOrg = 'org-b';
      rpcControls.queryClient.setQueryData(boardKey, makeBoard([taskB]));
    });

    await act(async () => {
      root.render(wrap('vi', <WaveHarness key="org-b" />));
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="task-priority-badge"]')!);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="inline-priority-option-urgent"]')!);
    });
    expect(invalidateSpy).not.toHaveBeenCalled();

    await act(async () => {
      orgBDef.resolve({
        projectId: PROJECT_ID,
        taskId: taskB.id,
        priority: 'urgent',
        issueType: 'task',
        milestoneId: null,
        labels: [],
      });
      await flushAsync();
    });

    // Org B MUST drain & invalidate immediately while Org A is still in flight (refreshProjectQueries runs 5 invalidations).
    expect(invalidateSpy).toHaveBeenCalledTimes(5);
    invalidateSpy.mockClear();

    // Settling Org A later must not trigger cross-org invalidation or error toasts in Org B.
    await act(async () => {
      orgADef.reject(new Error('late org-a failure'));
      await flushAsync();
    });
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(rpcControls.toastCalls).toHaveLength(0);

    // Also test direct beginProjectBoardWave/endProjectBoardWave per-org isolation.
    let drainedA = 0;
    let drainedB = 0;
    beginProjectBoardWave(rpcControls.queryClient, 'org-x');
    beginProjectBoardWave(rpcControls.queryClient, 'org-y');
    endProjectBoardWave(rpcControls.queryClient, () => { drainedB += 1; }, 'org-y');
    expect(drainedB).toBe(1);
    expect(drainedA).toBe(0);
    endProjectBoardWave(rpcControls.queryClient, () => { drainedA += 1; }, 'org-x');
    expect(drainedA).toBe(1);
    invalidateSpy.mockRestore();
  });

  it('preserves latest revision and field rollbacks across optimistic remove while queued updates settle', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    rpcControls.currentOrg = 'demo-org';
    const boardKey = ['projects', 'board', { projectId: PROJECT_ID }];
    const targetTask = makeTask({
      id: 'race-task-1',
      title: 'Concurrent Remove & Queued Edits',
      revision: 1,
      assigneePositionId: SEAT_MINH.id,
      due: null,
      priority: 'low',
    });
    rpcControls.queryClient.setQueryData(boardKey, makeBoard([targetTask]));

    function ConcurrentHarness() {
      const [, setTick] = useState(0);
      useEffect(
        () =>
          rpcControls.queryClient.getQueryCache().subscribe((event) => {
            if (isBoardDataCacheEvent(event)) {
              setTick((n) => n + 1);
            }
          }),
        [],
      );
      const board = rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey);
      const currentTask = board?.tasks.find((item) => item.id === targetTask.id);
      if (!currentTask) {
        return <div data-testid="task-hidden" />;
      }
      return (
        <div>
          <InlinePriorityEditor task={currentTask} projectId={PROJECT_ID} canEdit />
          <InlineAssigneeEditor task={currentTask} projectId={PROJECT_ID} seats={[SEAT_MINH, SEAT_ALT]} canEdit />
          <InlineDueDateEditor task={currentTask} projectId={PROJECT_ID} canEdit />
        </div>
      );
    }

    await act(async () => {
      root.render(wrap('vi', <ConcurrentHarness />));
    });

    const priDef = createDeferred<unknown>();
    const assigneeDef = createDeferred<unknown>();
    const dueDef = createDeferred<unknown>();
    rpcControls.setMetadataQueue.push(() => priDef.promise);
    rpcControls.tasksUpdateQueue.push(() => assigneeDef.promise, () => dueDef.promise);

    // 1) Queue Priority failure candidate + Assignee (#1, rev 1 -> 2) + Due Date (#2).
    await act(async () => {
      clickNode(container.querySelector('[data-testid="task-priority-badge"]')!);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="inline-priority-option-urgent"]')!);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="task-assignee-chip"]')!);
    });
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="inline-assignee-option-${SEAT_ALT.id}"]`)!);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="task-due-badge"]')!);
    });
    const dueInput = container.querySelector('[data-testid="inline-due-input"]')!;
    await act(async () => {
      setInputValue(dueInput, '2027-10-15');
    });
    await act(async () => {
      submitForm(dueInput.closest('form')!);
    });

    // 2) Optimistically remove task from cache BEFORE Assignee/Due settle.
    let removeCtx!: ReturnType<typeof applyOptimisticTaskRemove>;
    await act(async () => {
      removeCtx = applyOptimisticTaskRemove(rpcControls.queryClient, {
        projectId: PROJECT_ID,
        taskId: targetTask.id,
        beginWave: false,
        originOrg: 'demo-org',
      });
    });
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks).toHaveLength(0);

    // 3) Settle Assignee with revision=2 while task is hidden, plus Priority failure while task is hidden.
    await act(async () => {
      assigneeDef.resolve({ taskId: targetTask.id, revision: 2 });
      priDef.reject(new Error('priority failed while removed'));
      await flushAsync();
    });

    // Chained Due Date #2 MUST receive expectedRevision: 2 (not stale revision 1!).
    expect(readLatestTaskRevision(rpcControls.queryClient, targetTask.id, 1, PROJECT_ID, 'demo-org')).toBe(2);
    expect(rpcControls.tasksUpdateCalls[1]?.expectedRevision).toBe(2);

    await act(async () => {
      dueDef.resolve({ taskId: targetTask.id, revision: 3 });
      await flushAsync();
    });
    expect(readLatestTaskRevision(rpcControls.queryClient, targetTask.id, 1, PROJECT_ID, 'demo-org')).toBe(3);

    // 4) Remove fails & rolls back: restored task has revision=3, succeeded Assignee & Due, and rolled-back Priority!
    await act(async () => {
      rollbackOptimisticTaskRemove(rpcControls.queryClient, removeCtx);
    });
    const restoredBoard = rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)!;
    expect(restoredBoard.tasks).toHaveLength(1);
    const restoredTask = restoredBoard.tasks[0]!;
    expect(restoredTask.revision).toBe(3);
    expect(restoredTask.assigneePositionId).toBe(SEAT_ALT.id);
    expect(restoredTask.due).toContain('2027-10-15');
    expect(restoredTask.priority).toBe('low');

    // Committed remove clears tracked revision once no task queue is active.
    await act(async () => {
      updateOptimisticTaskRevision(rpcControls.queryClient, targetTask.id, 4, PROJECT_ID, 'demo-org');
      finishOptimisticTaskRemove(rpcControls.queryClient, undefined, {
        committed: true,
        projectId: PROJECT_ID,
        taskId: targetTask.id,
        originOrg: 'demo-org',
      });
      rpcControls.queryClient.clear();
    });
    expect(readLatestTaskRevision(rpcControls.queryClient, targetTask.id, undefined, PROJECT_ID, 'demo-org')).toBeUndefined();
  });
});
