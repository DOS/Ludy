// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted DOM tests for Wave 32D Slice 1 (#10252, Refs #8722):
//   - project-optimistic.ts helpers (dates synced across Board + Timeline, per-label & per-custom-field
//     concurrency tokens, multi-task bulk patch + rollback, org + cache-epoch guards)
//   - ProjectBulkActionBar 0ms optimistic updates, rollback, toast, and org/epoch isolation
//   - ProjectSpreadsheetView inline title, issueType, labels, and custom fields 0ms + rollback + org/epoch
//   - ProjectDetailView setTaskPoints, setTaskCycle, Timeline setTaskDates, and swimlane/group drags
//   - #8722 Req #6: Portal onOpenTask fallback to unfiltered timeTasksQuery and direct tasks.get.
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
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ProjectBoard,
  ProjectColumn,
  ProjectCustomField,
  ProjectCycle,
  ProjectLabel,
  ProjectMilestone,
  ProjectSeat,
  ProjectTaskCard,
  ProjectTimeline,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { bumpCacheEpoch, getCacheEpoch } from '../src/lib/cache-epoch.ts';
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
  tasksGetQueue: [] as Array<(input: Record<string, unknown>) => Promise<unknown>>,
  bulkUpdateQueue: [] as Array<(input: Record<string, unknown>) => Promise<unknown>>,
  setCustomFieldQueue: [] as Array<(input: Record<string, unknown>) => Promise<unknown>>,
  setTaskPointsQueue: [] as Array<(input: Record<string, unknown>) => Promise<unknown>>,
  setTaskCycleQueue: [] as Array<(input: Record<string, unknown>) => Promise<unknown>>,
  setTaskDatesQueue: [] as Array<(input: Record<string, unknown>) => Promise<unknown>>,
  boardQueryQueue: [] as Array<(input: Record<string, unknown>) => Promise<unknown>>,
  setMetadataCalls: [] as Array<Record<string, unknown>>,
  tasksUpdateCalls: [] as Array<Record<string, unknown>>,
  tasksGetCalls: [] as Array<Record<string, unknown>>,
  bulkUpdateCalls: [] as Array<Record<string, unknown>>,
  setCustomFieldCalls: [] as Array<Record<string, unknown>>,
  setTaskPointsCalls: [] as Array<Record<string, unknown>>,
  setTaskCycleCalls: [] as Array<Record<string, unknown>>,
  setTaskDatesCalls: [] as Array<Record<string, unknown>>,
  boardQueryCalls: [] as Array<Record<string, unknown>>,
  lastBoardGroupUpdater: null as
    | ((taskId: string, patch: Record<string, unknown>) => void)
    | null,
  lastTimelineDatesHandler: null as
    | ((
        input: { taskId: string; startOn: string | null; due: string | null },
        onSuccess?: () => void,
      ) => void)
    | null,
  lastPortalOpenTask: null as ((taskId: string) => void) | null,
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

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => v.slice(0, 10),
    dateTime: (v: string) => v,
    time: (v: string) => v.slice(11, 16),
    weekdayShort: () => 'Mon',
    number: (v: number | bigint | string) => String(v),
    money: (v: string) => `${v} VND`,
    aiAmount: (v: string) => v,
  }),
  useLocaleSetting: () => ({ locale: 'vi', setLocale: () => undefined }),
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
      return {
        taskId: input.id,
        revision: ((input.expectedRevision as number | undefined) ?? 1) + 1,
      };
    }
    if (fullPath === 'tasks.get') {
      rpcControls.tasksGetCalls.push(input);
      const next = rpcControls.tasksGetQueue.shift();
      if (next) return next(input);
      return null;
    }
    if (fullPath === 'projects.task.bulkUpdate') {
      rpcControls.bulkUpdateCalls.push(input);
      const next = rpcControls.bulkUpdateQueue.shift();
      if (next) return next(input);
      const ids = Array.isArray(input.taskIds) ? input.taskIds : [];
      return { updatedCount: ids.length };
    }
    if (fullPath === 'projects.task.setCustomField') {
      rpcControls.setCustomFieldCalls.push(input);
      const next = rpcControls.setCustomFieldQueue.shift();
      if (next) return next(input);
      return {
        projectId: input.projectId,
        taskId: input.taskId,
        fieldId: input.fieldId,
      };
    }
    if (fullPath === 'projects.setTaskPoints') {
      rpcControls.setTaskPointsCalls.push(input);
      const next = rpcControls.setTaskPointsQueue.shift();
      if (next) return next(input);
      return {
        projectId: input.projectId,
        taskId: input.taskId,
        storyPoints: input.storyPoints ?? null,
      };
    }
    if (fullPath === 'projects.setTaskCycle') {
      rpcControls.setTaskCycleCalls.push(input);
      const next = rpcControls.setTaskCycleQueue.shift();
      if (next) return next(input);
      return {
        projectId: input.projectId,
        taskId: input.taskId,
        cycleId: input.cycleId ?? null,
      };
    }
    if (fullPath === 'projects.setTaskDates') {
      rpcControls.setTaskDatesCalls.push(input);
      const next = rpcControls.setTaskDatesQueue.shift();
      if (next) return next(input);
      return {
        projectId: input.projectId,
        taskId: input.taskId,
        startOn: input.startOn ?? null,
        due: input.due ?? null,
      };
    }
    if (fullPath === 'projects.board') {
      rpcControls.boardQueryCalls.push(input);
      const next = rpcControls.boardQueryQueue.shift();
      if (next) return next(input);
      const cached = rpcControls.queryClient.getQueryData(['projects', 'board', input]);
      if (cached !== undefined) return cached;
      return Promise.reject(new Error('not seeded'));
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
          const fullPath = path.join('.');
          return (args?: { input?: unknown }) => {
            const input = (args?.input ?? {}) as Record<string, unknown>;
            const queryKey = [...path, input];
            return {
              queryKey,
              queryFn: () => {
                if (fullPath === 'projects.board') {
                  return dispatchRpc(fullPath, input);
                }
                const cached = rpcControls.queryClient.getQueryData(queryKey);
                if (cached !== undefined) return Promise.resolve(cached);
                return Promise.reject(new Error(`not fetched in unit test: ${fullPath}`));
              },
            };
          };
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
      apply: (_target, _thisArg, argList) =>
        dispatchRpc(path.join('.'), (argList[0] ?? {}) as Record<string, unknown>),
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

  const wrapTag =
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
    DialogDescription: wrapTag('p'),
    DialogFooter: wrapTag('div'),
    DialogHeader: wrapTag('div'),
    DialogTitle: wrapTag('h2'),
    DialogTrigger,
  };
});

vi.mock('@ludy/ui/components/dropdown-menu', () => {
  const MenuCtx = createContext<{ open: boolean; setOpen: (next: boolean) => void }>({
    open: false,
    setOpen: () => undefined,
  });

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

  return {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuGroup: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    DropdownMenuItem: ({
      children,
      onClick,
      ...rest
    }: {
      children?: ReactNode;
      onClick?: (e: unknown) => void;
      [key: string]: unknown;
    }) => (
      <button type="button" role="menuitem" onClick={onClick} {...rest}>
        {children}
      </button>
    ),
    DropdownMenuLabel: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    DropdownMenuLinkItem: ({ children, href, ...rest }: { children?: ReactNode; href?: string; [key: string]: unknown }) => (
      <a href={href ?? '#'} {...rest}>
        {children}
      </a>
    ),
    DropdownMenuRadioGroup: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    DropdownMenuRadioItem: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    DropdownMenuSeparator: () => <hr />,
    DropdownMenuTrigger,
  };
});

vi.mock('@ludy/ui/components/tabs', () => ({
  Tabs: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => <div {...rest}>{children}</div>,
  TabsList: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <div role="tablist" {...rest}>
      {children}
    </div>
  ),
  TabsTrigger: ({
    children,
    onClick,
    ...rest
  }: {
    children?: ReactNode;
    onClick?: (e: unknown) => void;
    [key: string]: unknown;
  }) => (
    <button type="button" role="tab" onClick={onClick} {...rest}>
      {children}
    </button>
  ),
  TabsContent: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <div role="tabpanel" {...rest}>
      {children}
    </div>
  ),
}));

vi.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ children }: { children?: ReactNode }) => <>{children}</>,
  SheetBody: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SheetClose: ({ children }: { children?: ReactNode }) => <>{children}</>,
  SheetContent: () => null,
  SheetDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  SheetFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SheetHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SheetTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
  SheetTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));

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

vi.mock('../src/components/project-task-dialog.tsx', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    EditProjectTaskDialog: ({ task }: { task: ProjectTaskCard | null }) =>
      task ? (
        <div data-testid="probe-edit-task-dialog" data-task-id={task.id} data-task-title={task.title}>
          {task.title}
        </div>
      ) : null,
  };
});

vi.mock('../src/components/project-board.tsx', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    ProjectBoardView: ({
      tasks,
      onUpdateTaskGroupFields,
    }: {
      tasks: readonly ProjectTaskCard[];
      onUpdateTaskGroupFields?: (taskId: string, patch: Record<string, unknown>) => void;
    }) => {
      rpcControls.lastBoardGroupUpdater = onUpdateTaskGroupFields ?? null;
      return (
        <div data-testid="probe-board-view">
          {tasks.map((t) => (
            <div
              key={t.id}
              data-testid={`probe-board-card-${t.id}`}
              data-priority={t.priority ?? 'none'}
              data-assignee={t.assigneePositionId ?? ''}
              data-milestone={t.milestoneId ?? ''}
            >
              {t.title}
            </div>
          ))}
        </div>
      );
    },
  };
});

vi.mock('../src/components/project-timeline.tsx', () => ({
  ProjectTimelineView: ({
    timeline,
    onSetTaskDates,
  }: {
    timeline: ProjectTimeline;
    onSetTaskDates: (
      input: { taskId: string; startOn: string | null; due: string | null },
      onSuccess?: () => void,
    ) => void;
  }) => {
    rpcControls.lastTimelineDatesHandler = onSetTaskDates;
    return (
      <div data-testid="probe-timeline-view">
        {timeline.tasks.map((item) => (
          <div
            key={item.id}
            data-testid={`probe-timeline-bar-${item.id}`}
            data-start-on={item.startOn ?? ''}
            data-due={item.due ?? ''}
          >
            {item.title}
          </div>
        ))}
      </div>
    );
  },
}));

vi.mock('../src/components/project-portal-panel.tsx', () => ({
  ProjectPortalPanel: ({
    tasks,
    onOpenTask,
  }: {
    tasks: readonly ProjectTaskCard[];
    onOpenTask?: (taskId: string) => void;
  }) => {
    rpcControls.lastPortalOpenTask = onOpenTask ?? null;
    return (
      <div data-testid="probe-portal-panel" data-task-count={String(tasks.length)}>
        Portal Probe
      </div>
    );
  },
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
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

const {
  applyOptimisticBulkTaskUpdate,
  applyOptimisticTaskCustomFieldPatch,
  applyOptimisticTaskFieldPatch,
  applyOptimisticTaskLabelPatch,
  buildOptimisticCustomFieldValue,
  commitOptimisticBulkPatchBaseline,
  commitOptimisticTaskFieldBaseline,
  finishOptimisticBulkPatch,
  finishOptimisticTaskFieldPatch,
  rollbackOptimisticBulkPatch,
  rollbackOptimisticTaskFieldPatch,
} = await import('../src/lib/project-optimistic.ts');
const { DEFAULT_PROJECT_DISPLAY_PREFS } = await import('../src/lib/project-display-prefs.ts');
const {
  resetSpreadsheetColumnVisibility,
  setSpreadsheetColumnVisibility,
} = await import('../src/lib/project-spreadsheet.ts');
const { ProjectBulkActionBar } = await import('../src/components/project-bulk-action-bar.tsx');
const { ProjectSpreadsheetView } = await import('../src/components/projects/project-spreadsheet-view.tsx');
const { ProjectDetailView, taskDetailToProjectTaskCard } = await import('../src/routes/projects.tsx');

const PROJECT_ID = '00000000-0000-4000-8000-000000000001';
const SEAT_MINH: ProjectSeat = {
  id: '00000000-0000-4000-8000-000000000011',
  title: 'Kỹ sư Frontend',
  status: 'active',
  onProject: true,
  holder: { type: 'user', userId: 'u-1', displayName: 'Minh', email: 'minh@example.com' },
};
const SEAT_LAN: ProjectSeat = {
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
const COL_IN_PROGRESS: ProjectColumn = {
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
const LABEL_FE: ProjectLabel = {
  id: '00000000-0000-4000-8000-000000000401',
  projectId: PROJECT_ID,
  name: 'Frontend',
  colorToken: 'label-blue',
  description: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  taskCount: 1,
};
const LABEL_QA: ProjectLabel = {
  id: '00000000-0000-4000-8000-000000000402',
  projectId: PROJECT_ID,
  name: 'QA',
  colorToken: 'label-green',
  description: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  taskCount: 0,
};
const CYCLE_1: ProjectCycle = {
  id: '00000000-0000-4000-8000-000000000501',
  projectId: PROJECT_ID,
  number: 1,
  name: 'Sprint 1',
  goal: null,
  status: 'active',
  startsOn: '2026-12-01',
  endsOn: '2026-12-14',
  startedAt: '2026-12-01T00:00:00.000Z',
  completedAt: null,
  totalTasks: 1,
  openTasks: 1,
  doneTasks: 0,
  cancelledTasks: 0,
  totalPoints: 5,
  donePoints: 0,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};
const CF_READY: ProjectCustomField = {
  id: '00000000-0000-4000-8000-000000000601',
  projectId: PROJECT_ID,
  key: 'qa_ready',
  name: 'Sẵn sàng QA',
  fieldType: 'checkbox',
  options: null,
  showOnCard: true,
  showInPortal: false,
  position: 0,
  archivedAt: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};
const CF_NOTES: ProjectCustomField = {
  id: '00000000-0000-4000-8000-000000000602',
  projectId: PROJECT_ID,
  key: 'delivery_note',
  name: 'Ghi chú giao hàng',
  fieldType: 'text',
  options: null,
  showOnCard: false,
  showInPortal: false,
  position: 1,
  archivedAt: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

function makeTask(overrides: Partial<ProjectTaskCard> = {}): ProjectTaskCard {
  return {
    id: '00000000-0000-4000-8000-000000000101',
    title: 'Hoàn thiện Sprint 32D',
    description: null,
    status: 'todo',
    columnId: COL_TODO.id,
    assigneePositionId: SEAT_MINH.id,
    startOn: '2026-12-10',
    due: '2026-12-15T00:00:00.000Z',
    revision: 2,
    tainted: false,
    checkedOut: false,
    commentCount: 0,
    checklist: [],
    priority: 'low',
    issueType: 'task',
    milestoneId: null,
    milestoneName: null,
    labels: [],
    cycleId: null,
    storyPoints: 3,
    taskKey: 'LUD-32',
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

function makeBoard(tasks: ProjectTaskCard[], projectOverrides: Partial<ProjectBoard['project']> = {}): ProjectBoard {
  return {
    project: {
      id: PROJECT_ID,
      name: 'Wave 32D Optimistic',
      description: '0ms Optimistic Projects',
      ownerUserId: 'u-1',
      ownerName: 'Minh',
      status: 'active',
      visibility: 'org',
      canManage: true,
      canWrite: true,
      cyclesEnabled: true,
      pointsEnabled: true,
      githubEnabled: false,
      taskKeyPrefix: 'LUD',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      ...projectOverrides,
    },
    members: [{ userId: 'u-1', role: 'owner', displayName: 'Minh', email: null, onProject: true }],
    seats: [SEAT_MINH, SEAT_LAN],
    isTeamOrg: true,
    viewerHasSeat: true,
    tasks,
    columns: [COL_TODO, COL_IN_PROGRESS],
    milestones: [MILESTONE_V1],
    labels: [LABEL_FE, LABEL_QA],
    issueTemplates: [],
    customFields: [CF_READY, CF_NOTES],
    goalsEnabled: false,
    totalVisible: tasks.length,
    hiddenByEntityCount: 0,
    truncated: false,
  };
}

function makeTimeline(tasks: ProjectTaskCard[]): ProjectTimeline {
  const board = makeBoard(tasks);
  return {
    project: board.project,
    seats: board.seats,
    tasks: tasks.map((item) => ({
      id: item.id,
      title: item.title,
      description: item.description,
      status: item.status,
      startOn: item.startOn ?? null,
      due: item.due,
      assigneePositionId: item.assigneePositionId,
      assigneeTitle: item.assigneePositionId === SEAT_MINH.id ? SEAT_MINH.title : null,
      tainted: item.tainted,
      checkedOut: item.checkedOut,
      commentCount: item.commentCount,
      openBlockerCount: item.openBlockerCount ?? 0,
      blockingCount: item.blockingCount ?? 0,
      createdAt: item.createdAt,
      updatedAt: item.addedAt,
    })),
    edges: [],
    conflicts: [],
    criticalPathTaskIds: [],
    criticalPathLength: 0,
    criticalPathSpanDays: 0,
    cycles: [],
    totalVisible: tasks.length,
    hiddenByEntityCount: 0,
    truncated: false,
    today: '2026-12-12',
  };
}

const domHarness = createScopedDomHarness(() => {
  rpcControls.currentOrg = 'demo-org';
  rpcControls.toastCalls.length = 0;
  rpcControls.setMetadataQueue.length = 0;
  rpcControls.tasksUpdateQueue.length = 0;
  rpcControls.tasksGetQueue.length = 0;
  rpcControls.bulkUpdateQueue.length = 0;
  rpcControls.setCustomFieldQueue.length = 0;
  rpcControls.setTaskPointsQueue.length = 0;
  rpcControls.setTaskCycleQueue.length = 0;
  rpcControls.setTaskDatesQueue.length = 0;
  rpcControls.boardQueryQueue.length = 0;
  rpcControls.setMetadataCalls.length = 0;
  rpcControls.tasksUpdateCalls.length = 0;
  rpcControls.tasksGetCalls.length = 0;
  rpcControls.bulkUpdateCalls.length = 0;
  rpcControls.setCustomFieldCalls.length = 0;
  rpcControls.setTaskPointsCalls.length = 0;
  rpcControls.setTaskCycleCalls.length = 0;
  rpcControls.setTaskDatesCalls.length = 0;
  rpcControls.boardQueryCalls.length = 0;
  rpcControls.lastBoardGroupUpdater = null;
  rpcControls.lastTimelineDatesHandler = null;
  rpcControls.lastPortalOpenTask = null;
  resetSpreadsheetColumnVisibility(PROJECT_ID);
  rpcControls.queryClient.clear();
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

function setSelectValue(select: FakeDomNode, nextValue: string): void {
  fakeValueSetter?.call(select, nextValue);
  select.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise<void>((resolve) => setTimeout(resolve, 15));
}

afterEach(async () => {
  await domHarness.teardownScopedDom();
});

describe('Wave 32D Slice 1: project-optimistic.ts helpers & guards', () => {
  it('syncs dates across ProjectBoard and ProjectTimeline caches with sibling tokens and org/epoch rollback guards', () => {
    const qc = rpcControls.queryClient;
    rpcControls.currentOrg = 'org-a';
    const task = makeTask({ startOn: '2026-12-01', due: '2026-12-05T00:00:00.000Z' });
    const boardKey = ['projects', 'board', { projectId: PROJECT_ID }];
    const timelineKey = ['projects', 'timeline', { projectId: PROJECT_ID }];
    qc.setQueryData(boardKey, makeBoard([task]));
    qc.setQueryData(timelineKey, makeTimeline([task]));

    const ctx1 = applyOptimisticTaskFieldPatch(qc, {
      taskId: task.id,
      projectId: PROJECT_ID,
      field: 'dates',
      patch: { startOn: '2026-12-03', due: '2026-12-08T00:00:00.000Z' },
      originOrg: 'org-a',
      originEpoch: getCacheEpoch(qc),
    });

    expect(qc.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.startOn).toBe('2026-12-03');
    expect(qc.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.due).toBe('2026-12-08T00:00:00.000Z');
    expect(qc.getQueryData<ProjectTimeline>(timelineKey)?.tasks[0]?.startOn).toBe('2026-12-03');
    expect(qc.getQueryData<ProjectTimeline>(timelineKey)?.tasks[0]?.due).toBe('2026-12-08T00:00:00.000Z');

    const ctx2 = applyOptimisticTaskFieldPatch(qc, {
      taskId: task.id,
      projectId: PROJECT_ID,
      field: 'dates',
      patch: { startOn: '2026-12-10', due: '2026-12-20T00:00:00.000Z' },
      originOrg: 'org-a',
      originEpoch: getCacheEpoch(qc),
    });

    // Commit first edit, then roll back second edit: must restore committed baseline from edit 1.
    commitOptimisticTaskFieldBaseline(qc, ctx1);
    finishOptimisticTaskFieldPatch(qc, ctx1, () => undefined);
    rollbackOptimisticTaskFieldPatch(qc, ctx2);
    let drained = false;
    finishOptimisticTaskFieldPatch(qc, ctx2, () => {
      drained = true;
    });

    expect(drained).toBe(true);
    expect(qc.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.startOn).toBe('2026-12-03');
    expect(qc.getQueryData<ProjectTimeline>(timelineKey)?.tasks[0]?.startOn).toBe('2026-12-03');
    expect(qc.getQueryData<ProjectTimeline>(timelineKey)?.tasks[0]?.due).toBe('2026-12-08T00:00:00.000Z');

    // Epoch bump mid-flight suppresses rollback and wave drain.
    const ctx3 = applyOptimisticTaskFieldPatch(qc, {
      taskId: task.id,
      projectId: PROJECT_ID,
      field: 'dates',
      patch: { startOn: '2026-12-25', due: '2026-12-30T00:00:00.000Z' },
      originOrg: 'org-a',
      originEpoch: getCacheEpoch(qc),
    });
    bumpCacheEpoch(qc);
    let staleDrained = false;
    rollbackOptimisticTaskFieldPatch(qc, ctx3);
    finishOptimisticTaskFieldPatch(qc, ctx3, () => {
      staleDrained = true;
    });
    expect(staleDrained).toBe(false);
    expect(qc.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.startOn).toBe('2026-12-25');
  });

  it('isolates concurrent per-label and per-custom-field patches and supports multi-task bulk rollback', () => {
    const qc = rpcControls.queryClient;
    rpcControls.currentOrg = 'org-a';
    const task1 = makeTask({
      id: '00000000-0000-4000-8000-000000000101',
      priority: 'low',
      status: 'todo',
      columnId: COL_TODO.id,
      labels: [],
      customFields: [],
    });
    const task2 = makeTask({
      id: '00000000-0000-4000-8000-000000000102',
      title: 'Second task',
      priority: 'medium',
      status: 'todo',
      columnId: COL_TODO.id,
      labels: [{ id: LABEL_FE.id, name: LABEL_FE.name, colorToken: LABEL_FE.colorToken }],
      customFields: [buildOptimisticCustomFieldValue(CF_READY, { boolValue: false })!],
    });
    const boardKey = ['projects', 'board', { projectId: PROJECT_ID }];
    qc.setQueryData(boardKey, makeBoard([task1, task2]));

    // Sibling labels toggled concurrently on task1: FE fails, QA succeeds.
    const lblFe = applyOptimisticTaskLabelPatch(qc, {
      projectId: PROJECT_ID,
      taskId: task1.id,
      labelId: LABEL_FE.id,
      label: LABEL_FE,
      action: 'add',
      originOrg: 'org-a',
    });
    const lblQa = applyOptimisticTaskLabelPatch(qc, {
      projectId: PROJECT_ID,
      taskId: task1.id,
      labelId: LABEL_QA.id,
      label: LABEL_QA,
      action: 'add',
      originOrg: 'org-a',
    });
    expect(qc.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.labels?.map((l) => l.id)).toEqual([
      LABEL_FE.id,
      LABEL_QA.id,
    ]);

    rollbackOptimisticTaskFieldPatch(qc, lblFe);
    finishOptimisticTaskFieldPatch(qc, lblFe, () => undefined);
    commitOptimisticTaskFieldBaseline(qc, lblQa);
    finishOptimisticTaskFieldPatch(qc, lblQa, () => undefined);
    expect(qc.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.labels?.map((l) => l.id)).toEqual([
      LABEL_QA.id,
    ]);

    // Sibling custom fields edited concurrently on task1: CF_READY succeeds, CF_NOTES fails.
    const cfReady = applyOptimisticTaskCustomFieldPatch(qc, {
      projectId: PROJECT_ID,
      taskId: task1.id,
      fieldId: CF_READY.id,
      field: CF_READY,
      value: { boolValue: true },
      originOrg: 'org-a',
    });
    const cfNotes = applyOptimisticTaskCustomFieldPatch(qc, {
      projectId: PROJECT_ID,
      taskId: task1.id,
      fieldId: CF_NOTES.id,
      field: CF_NOTES,
      value: { textValue: 'Ghi chú tạm' },
      originOrg: 'org-a',
    });
    commitOptimisticTaskFieldBaseline(qc, cfReady);
    finishOptimisticTaskFieldPatch(qc, cfReady, () => undefined);
    rollbackOptimisticTaskFieldPatch(qc, cfNotes);
    finishOptimisticTaskFieldPatch(qc, cfNotes, () => undefined);
    const task1Fields = qc.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.customFields ?? [];
    expect(task1Fields).toHaveLength(1);
    expect(task1Fields[0]?.fieldId).toBe(CF_READY.id);
    expect(task1Fields[0]?.boolValue).toBe(true);

    // Multi-task bulk patch + rollback restores both tasks cleanly.
    const bulkCtx = applyOptimisticBulkTaskUpdate(qc, {
      projectId: PROJECT_ID,
      taskIds: [task1.id, task2.id],
      columnId: COL_IN_PROGRESS.id,
      columnsCatalog: [COL_TODO, COL_IN_PROGRESS],
      priority: 'urgent',
      issueType: 'bug',
      assigneePositionId: SEAT_LAN.id,
      milestoneId: MILESTONE_V1.id,
      milestonesCatalog: [MILESTONE_V1],
      cycleId: CYCLE_1.id,
      addLabelIds: [LABEL_FE.id],
      removeLabelIds: [LABEL_QA.id],
      labelsCatalog: [LABEL_FE, LABEL_QA],
      customFieldUpdates: [{ fieldId: CF_NOTES.id, value: { textValue: 'Bulk note' } }],
      customFieldsCatalog: [CF_READY, CF_NOTES],
      originOrg: 'org-a',
    });

    const patchedTasks = qc.getQueryData<ProjectBoard>(boardKey)?.tasks ?? [];
    expect(patchedTasks[0]?.status).toBe('in_progress');
    expect(patchedTasks[0]?.columnId).toBe(COL_IN_PROGRESS.id);
    expect(patchedTasks[0]?.priority).toBe('urgent');
    expect(patchedTasks[0]?.milestoneName).toBe(MILESTONE_V1.name);
    expect(patchedTasks[0]?.cycleId).toBe(CYCLE_1.id);
    expect(patchedTasks[0]?.labels?.map((l) => l.id)).toEqual([LABEL_FE.id]);
    expect(patchedTasks[1]?.priority).toBe('urgent');
    expect(patchedTasks[1]?.assigneePositionId).toBe(SEAT_LAN.id);
    expect(patchedTasks[1]?.customFields?.find((f) => f.fieldId === CF_NOTES.id)?.textValue).toBe('Bulk note');

    let bulkDrained = false;
    rollbackOptimisticBulkPatch(qc, bulkCtx);
    finishOptimisticBulkPatch(qc, bulkCtx, () => {
      bulkDrained = true;
    });
    expect(bulkDrained).toBe(true);
    const rolledTasks = qc.getQueryData<ProjectBoard>(boardKey)?.tasks ?? [];
    expect(rolledTasks[0]?.status).toBe('todo');
    expect(rolledTasks[0]?.columnId).toBe(COL_TODO.id);
    expect(rolledTasks[0]?.priority).toBe('low');
    expect(rolledTasks[0]?.milestoneId).toBeNull();
    expect(rolledTasks[0]?.cycleId).toBeNull();
    expect(rolledTasks[0]?.labels?.map((l) => l.id)).toEqual([LABEL_QA.id]);
    expect(rolledTasks[1]?.priority).toBe('medium');
    expect(rolledTasks[1]?.assigneePositionId).toBe(SEAT_MINH.id);
    expect(rolledTasks[1]?.customFields?.find((f) => f.fieldId === CF_NOTES.id)).toBeUndefined();

    // Verify commitOptimisticBulkPatchBaseline preserves committed state.
    const bulkOk = applyOptimisticBulkTaskUpdate(qc, {
      projectId: PROJECT_ID,
      taskIds: [task1.id],
      priority: 'high',
      originOrg: 'org-a',
    });
    commitOptimisticBulkPatchBaseline(qc, bulkOk);
    finishOptimisticBulkPatch(qc, bulkOk, () => undefined);
    expect(qc.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.priority).toBe('high');
  });

  it('converts TaskDetail fallback payloads into ProjectTaskCard cleanly via taskDetailToProjectTaskCard', () => {
    const card = taskDetailToProjectTaskCard({
      task: {
        id: '00000000-0000-4000-8000-000000000999',
        title: 'Yêu cầu chỉnh sửa từ khách hàng',
        description: 'Đổi màu nút chính',
        status: 'in_progress',
        assigneePositionId: SEAT_LAN.id,
        parentTaskId: null,
        tainted: false,
        checkedOut: false,
        due: '2026-12-28T00:00:00.000Z',
        checklist: [{ text: 'Kiểm tra mobile', done: false }],
        revision: 7,
        createdAt: '2026-12-12T08:00:00.000Z',
      },
      comments: [{ id: 'cm-1' }, { id: 'cm-2' }],
    });
    expect(card.id).toBe('00000000-0000-4000-8000-000000000999');
    expect(card.title).toBe('Yêu cầu chỉnh sửa từ khách hàng');
    expect(card.status).toBe('in_progress');
    expect(card.revision).toBe(7);
    expect(card.commentCount).toBe(2);
    expect(card.checklist).toHaveLength(1);
  });
});

describe('Wave 32D Slice 1: ProjectBulkActionBar 0ms optimistic UI', () => {
  it('applies 0ms board patch across selected tasks, rolls back with error toast on failure, and respects org/epoch switches', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    rpcControls.currentOrg = 'org-a';
    const boardKey = ['projects', 'board', { projectId: PROJECT_ID }];
    const task1 = makeTask({ id: '00000000-0000-4000-8000-000000000101', priority: 'low' });
    const task2 = makeTask({ id: '00000000-0000-4000-8000-000000000102', title: 'Task 2', priority: 'medium' });
    rpcControls.queryClient.setQueryData(boardKey, makeBoard([task1, task2]));

    const onClearSelection = vi.fn();
    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectBulkActionBar
            slug="org-a"
            projectId={PROJECT_ID}
            selectedTaskIds={[task1.id, task2.id]}
            columns={[COL_TODO, COL_IN_PROGRESS]}
            seats={[SEAT_MINH, SEAT_LAN]}
            milestones={[MILESTONE_V1]}
            cycles={[CYCLE_1]}
            labels={[LABEL_FE, LABEL_QA]}
            customFields={[CF_READY, CF_NOTES]}
            cyclesEnabled={true}
            onClearSelection={onClearSelection}
          />,
        ),
      );
    });

    // 1) Failure path: 0ms patch -> reject -> rollback + error toast + inline error.
    const failDef = createDeferred<{ updatedCount: number }>();
    rpcControls.bulkUpdateQueue.push(() => failDef.promise);

    await act(async () => {
      const prioritySelect = container.querySelector('[data-testid="bulk-priority-select"]')!;
      setSelectValue(prioritySelect, 'urgent');
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="bulk-apply-button"]')!);
    });

    // Immediate 0ms cache patch before server resolves.
    expect(rpcControls.bulkUpdateCalls).toHaveLength(1);
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks.map((t) => t.priority)).toEqual([
      'urgent',
      'urgent',
    ]);

    await act(async () => {
      failDef.reject(new Error('Không thể cập nhật hàng loạt'));
      await flushAsync();
    });

    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks.map((t) => t.priority)).toEqual([
      'low',
      'medium',
    ]);
    expect(rpcControls.toastCalls).toEqual([
      { message: 'Không thể cập nhật hàng loạt', kind: 'error' },
    ]);
    expect(container.querySelector('[data-testid="bulk-error-text"]')).not.toBeNull();
    expect(onClearSelection).not.toHaveBeenCalled();

    // 2) Org/epoch switch mid-flight must suppress rollback, error toast, and invalidation.
    rpcControls.toastCalls.length = 0;
    const staleDef = createDeferred<{ updatedCount: number }>();
    rpcControls.bulkUpdateQueue.push(() => staleDef.promise);
    const invalidateSpy = vi.spyOn(rpcControls.queryClient, 'invalidateQueries');
    invalidateSpy.mockClear();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="bulk-apply-button"]')!);
    });
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.priority).toBe('urgent');

    await act(async () => {
      rpcControls.queryClient.clear();
      rpcControls.currentOrg = 'org-b';
      invalidateSpy.mockClear();
    });
    await act(async () => {
      staleDef.reject(new Error('org-a bulk failed after switch'));
      await flushAsync();
    });
    expect(rpcControls.queryClient.getQueryData(boardKey)).toBeUndefined();
    expect(rpcControls.toastCalls).toHaveLength(0);
    expect(invalidateSpy).not.toHaveBeenCalled();

    // 3) Success path in org-b commits baseline, clears selection, and emits success toast.
    const taskB = makeTask({ id: '00000000-0000-4000-8000-000000000199', priority: 'low' });
    rpcControls.queryClient.setQueryData(boardKey, makeBoard([taskB]));
    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectBulkActionBar
            key="org-b"
            slug="org-b"
            projectId={PROJECT_ID}
            selectedTaskIds={[taskB.id]}
            columns={[COL_TODO, COL_IN_PROGRESS]}
            seats={[SEAT_MINH, SEAT_LAN]}
            milestones={[MILESTONE_V1]}
            cycles={[CYCLE_1]}
            labels={[LABEL_FE, LABEL_QA]}
            customFields={[CF_READY, CF_NOTES]}
            cyclesEnabled={true}
            onClearSelection={onClearSelection}
          />,
        ),
      );
    });
    const okDef = createDeferred<{ updatedCount: number }>();
    rpcControls.bulkUpdateQueue.push(() => okDef.promise);
    await act(async () => {
      const prioritySelect = container.querySelector('[data-testid="bulk-priority-select"]')!;
      setSelectValue(prioritySelect, 'high');
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="bulk-apply-button"]')!);
    });
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.priority).toBe('high');

    await act(async () => {
      okDef.resolve({ updatedCount: 1 });
      await flushAsync();
    });
    expect(onClearSelection).toHaveBeenCalledTimes(1);
    expect(rpcControls.toastCalls.some((entry) => entry.kind === 'success')).toBe(true);
    invalidateSpy.mockRestore();
  });
});

describe('Wave 32D Slice 1: ProjectSpreadsheetView 0ms inline edits', () => {
  it('optimistically updates title, issueType, labels, and custom fields at 0ms with rollback and org/epoch guards', async () => {
    const body = domHarness.installScopedDom();
    setSpreadsheetColumnVisibility(PROJECT_ID, {
      issueType: true,
      labels: true,
      points: true,
      cycle: true,
    });
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    rpcControls.currentOrg = 'org-a';
    const boardKey = ['projects', 'board', { projectId: PROJECT_ID }];
    const initialTask = makeTask({
      id: '00000000-0000-4000-8000-000000000101',
      title: 'Tiêu đề gốc',
      issueType: 'task',
      revision: 3,
      labels: [],
      customFields: [],
    });
    rpcControls.queryClient.setQueryData(boardKey, makeBoard([initialTask]));

    function SpreadsheetHarness() {
      const board = rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey);
      return (
        <ProjectSpreadsheetView
          slug={rpcControls.currentOrg ?? 'org-a'}
          projectId={PROJECT_ID}
          tasks={board?.tasks ?? [initialTask]}
          seats={[SEAT_MINH, SEAT_LAN]}
          columns={[COL_TODO, COL_IN_PROGRESS]}
          labels={[LABEL_FE, LABEL_QA]}
          milestones={[MILESTONE_V1]}
          cycles={[CYCLE_1]}
          customFields={[CF_READY, CF_NOTES]}
          displayPrefs={DEFAULT_PROJECT_DISPLAY_PREFS}
          hideTopBar={true}
          canEdit={true}
          includeCancelled={false}
          creatingTask={false}
          cyclesEnabled={true}
          pointsEnabled={true}
          onMoveStatus={() => undefined}
          onCreateTask={() => undefined}
          onEditTask={() => undefined}
        />
      );
    }

    await act(async () => {
      root.render(wrap('vi', <SpreadsheetHarness />));
    });

    // 1) Inline Title edit: 0ms patch + expectedRevision + rollback on failure.
    const titleDef = createDeferred<unknown>();
    rpcControls.tasksUpdateQueue.push(() => titleDef.promise);

    await act(async () => {
      clickNode(container.querySelector(`[data-testid="spreadsheet-title-trigger-${initialTask.id}"]`)!);
    });
    await act(async () => {
      const input = container.querySelector(`[data-testid="spreadsheet-title-input-${initialTask.id}"]`)!;
      setInputValue(input, 'Tiêu đề mới tức thì');
    });
    await act(async () => {
      const form = container.querySelector(`[data-testid="spreadsheet-title-input-${initialTask.id}"]`)!.parentNode!;
      submitForm(form);
    });
    expect(rpcControls.tasksUpdateCalls).toHaveLength(1);
    expect(rpcControls.tasksUpdateCalls[0]?.expectedRevision).toBe(3);
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.title).toBe('Tiêu đề mới tức thì');

    await act(async () => {
      titleDef.reject(new Error('Lỗi lưu tiêu đề'));
      await flushAsync();
    });
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.title).toBe('Tiêu đề gốc');
    expect(rpcControls.toastCalls).toEqual([{ message: 'Lỗi lưu tiêu đề', kind: 'error' }]);

    // 2) Inline Issue Type edit: 0ms patch + rollback on failure.
    rpcControls.toastCalls.length = 0;
    const typeDef = createDeferred<unknown>();
    rpcControls.setMetadataQueue.push(() => typeDef.promise);

    await act(async () => {
      root.render(wrap('vi', <SpreadsheetHarness />));
    });
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="spreadsheet-issue-type-cell-${initialTask.id}"]`)!);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="spreadsheet-issue-type-option-bug"]')!);
    });
    expect(rpcControls.setMetadataCalls).toHaveLength(1);
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.issueType).toBe('bug');

    await act(async () => {
      typeDef.reject(new Error('Lỗi đổi loại việc'));
      await flushAsync();
    });
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.issueType).toBe('task');
    expect(rpcControls.toastCalls).toEqual([{ message: 'Lỗi đổi loại việc', kind: 'error' }]);

    // 3) Inline Labels toggle: 0ms add + rollback on failure.
    rpcControls.toastCalls.length = 0;
    const labelDef = createDeferred<unknown>();
    rpcControls.bulkUpdateQueue.push(() => labelDef.promise);

    await act(async () => {
      root.render(wrap('vi', <SpreadsheetHarness />));
    });
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="spreadsheet-labels-cell-${initialTask.id}"]`)!);
    });
    await act(async () => {
      const popover = container.querySelector(`[data-testid="spreadsheet-labels-popover-${initialTask.id}"]`)!;
      const checkboxes = popover.querySelectorAll('[role="checkbox"]');
      clickNode(checkboxes[0]!);
    });
    expect(rpcControls.bulkUpdateCalls).toHaveLength(1);
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.labels?.map((l) => l.id)).toEqual([
      LABEL_FE.id,
    ]);

    await act(async () => {
      labelDef.reject(new Error('Lỗi cập nhật nhãn'));
      await flushAsync();
    });
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.labels).toEqual([]);
    expect(rpcControls.toastCalls).toEqual([{ message: 'Lỗi cập nhật nhãn', kind: 'error' }]);

    // 4) Inline Custom Field checkbox & text popover: 0ms patch + rollback + org/epoch suppression.
    rpcControls.toastCalls.length = 0;
    const cfBoolDef = createDeferred<unknown>();
    rpcControls.setCustomFieldQueue.push(() => cfBoolDef.promise);

    await act(async () => {
      root.render(wrap('vi', <SpreadsheetHarness />));
    });
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="spreadsheet-cf-cell-${initialTask.id}-${CF_READY.id}"]`)!);
    });
    expect(rpcControls.setCustomFieldCalls).toHaveLength(1);
    expect(
      rpcControls.queryClient
        .getQueryData<ProjectBoard>(boardKey)
        ?.tasks[0]?.customFields?.find((f) => f.fieldId === CF_READY.id)?.boolValue,
    ).toBe(true);

    await act(async () => {
      cfBoolDef.reject(new Error('Lỗi lưu trường tùy chỉnh'));
      await flushAsync();
    });
    expect(
      rpcControls.queryClient
        .getQueryData<ProjectBoard>(boardKey)
        ?.tasks[0]?.customFields?.find((f) => f.fieldId === CF_READY.id),
    ).toBeUndefined();
    expect(rpcControls.toastCalls).toEqual([{ message: 'Lỗi lưu trường tùy chỉnh', kind: 'error' }]);

    // Org switch mid-flight on custom field text popover suppresses rollback and toast.
    rpcControls.toastCalls.length = 0;
    const cfTextDef = createDeferred<unknown>();
    rpcControls.setCustomFieldQueue.push(() => cfTextDef.promise);
    const invalidateSpy = vi.spyOn(rpcControls.queryClient, 'invalidateQueries');
    invalidateSpy.mockClear();

    await act(async () => {
      root.render(wrap('vi', <SpreadsheetHarness />));
    });
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="spreadsheet-cf-cell-${initialTask.id}-${CF_NOTES.id}"]`)!);
    });
    await act(async () => {
      const popover = container.querySelector(`[data-testid="spreadsheet-cf-popover-${initialTask.id}-${CF_NOTES.id}"]`)!;
      const textInput = popover.querySelector('input')!;
      setInputValue(textInput, 'Giao đợt 1');
    });
    await act(async () => {
      const popover = container.querySelector(`[data-testid="spreadsheet-cf-popover-${initialTask.id}-${CF_NOTES.id}"]`)!;
      const form = popover.querySelector('form')!;
      submitForm(form);
    });
    // Popover closed immediately at 0ms and cache patched.
    expect(
      container.querySelector(`[data-testid="spreadsheet-cf-popover-${initialTask.id}-${CF_NOTES.id}"]`),
    ).toBeNull();
    expect(
      rpcControls.queryClient
        .getQueryData<ProjectBoard>(boardKey)
        ?.tasks[0]?.customFields?.find((f) => f.fieldId === CF_NOTES.id)?.textValue,
    ).toBe('Giao đợt 1');

    await act(async () => {
      rpcControls.queryClient.clear();
      rpcControls.currentOrg = 'org-b';
      invalidateSpy.mockClear();
    });
    await act(async () => {
      cfTextDef.reject(new Error('org-a custom field error after switch'));
      await flushAsync();
    });
    expect(rpcControls.queryClient.getQueryData(boardKey)).toBeUndefined();
    expect(rpcControls.toastCalls).toHaveLength(0);
    expect(invalidateSpy).not.toHaveBeenCalled();
    invalidateSpy.mockRestore();
  });
});

describe('Wave 32D Slice 1: ProjectDetailView remaining mutations & #8722 Req #6', () => {
  it('optimistically updates swimlane/group drags, points, cycle, and Timeline dates with rollback + org/epoch guards', async () => {
    const body = domHarness.installScopedDom();
    setSpreadsheetColumnVisibility(PROJECT_ID, {
      issueType: true,
      labels: true,
      points: true,
      cycle: true,
    });
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    rpcControls.currentOrg = 'org-a';
    const task = makeTask({
      id: '00000000-0000-4000-8000-000000000101',
      priority: 'low',
      assigneePositionId: SEAT_MINH.id,
      milestoneId: null,
      milestoneName: null,
      storyPoints: 3,
      cycleId: null,
      startOn: '2026-12-10',
      due: '2026-12-15T00:00:00.000Z',
      revision: 4,
    });
    const boardKey = ['projects', 'board', { projectId: PROJECT_ID }];
    const cyclesKey = ['projects', 'listCycles', { projectId: PROJECT_ID }];
    const timelineKey = ['projects', 'timeline', { projectId: PROJECT_ID }];
    rpcControls.queryClient.setQueryData(boardKey, makeBoard([task]));
    rpcControls.queryClient.setQueryData(cyclesKey, { cycles: [CYCLE_1] });
    rpcControls.queryClient.setQueryData(timelineKey, makeTimeline([task]));

    // 1) Swimlane/group drag in Board view (metadata-only, assignee-only, and combined).
    await act(async () => {
      root.render(wrap('vi', <ProjectDetailView key="board-test" initialView="board" />));
      await flushAsync();
    });
    expect(rpcControls.lastBoardGroupUpdater).not.toBeNull();

    const metaDef = createDeferred<unknown>();
    rpcControls.setMetadataQueue.push(() => metaDef.promise);
    await act(async () => {
      rpcControls.lastBoardGroupUpdater!(task.id, { priority: 'urgent', milestoneId: MILESTONE_V1.id });
    });
    expect(rpcControls.setMetadataCalls).toHaveLength(1);
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.priority).toBe('urgent');
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.milestoneName).toBe(
      MILESTONE_V1.name,
    );
    await act(async () => {
      metaDef.reject(new Error('Lỗi kéo swimlane ưu tiên'));
      await flushAsync();
    });
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.priority).toBe('low');
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.milestoneId).toBeNull();
    expect(rpcControls.toastCalls).toEqual([{ message: 'Lỗi kéo swimlane ưu tiên', kind: 'error' }]);

    // Assignee-only drag uses tasks.update with expectedRevision and updates tracked revision on success.
    rpcControls.toastCalls.length = 0;
    const assigneeDef = createDeferred<unknown>();
    rpcControls.tasksUpdateQueue.push(() => assigneeDef.promise);
    await act(async () => {
      rpcControls.lastBoardGroupUpdater!(task.id, { assigneePositionId: SEAT_LAN.id });
    });
    expect(rpcControls.tasksUpdateCalls).toHaveLength(1);
    expect(rpcControls.tasksUpdateCalls[0]?.expectedRevision).toBe(4);
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.assigneePositionId).toBe(
      SEAT_LAN.id,
    );
    await act(async () => {
      assigneeDef.resolve({ taskId: task.id, revision: 5 });
      await flushAsync();
    });
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.revision).toBe(5);

    // Combined metadata + assignee drag uses projects.task.bulkUpdate and rolls back cleanly on error.
    const combinedDef = createDeferred<unknown>();
    rpcControls.bulkUpdateQueue.push(() => combinedDef.promise);
    await act(async () => {
      rpcControls.lastBoardGroupUpdater!(task.id, { priority: 'high', assigneePositionId: null });
    });
    expect(rpcControls.bulkUpdateCalls).toHaveLength(1);
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.priority).toBe('high');
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.assigneePositionId).toBeNull();
    await act(async () => {
      combinedDef.reject(new Error('Lỗi kéo nhóm kết hợp'));
      await flushAsync();
    });
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.priority).toBe('low');
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.assigneePositionId).toBe(
      SEAT_LAN.id,
    );
    expect(rpcControls.toastCalls).toEqual([{ message: 'Lỗi kéo nhóm kết hợp', kind: 'error' }]);

    // 2) Table view: setTaskPoints & setTaskCycle 0ms + rollback + toast.
    rpcControls.toastCalls.length = 0;
    await act(async () => {
      root.render(wrap('vi', <ProjectDetailView key="table-test" initialView="table" />));
      await flushAsync();
    });

    const pointsDef = createDeferred<unknown>();
    rpcControls.setTaskPointsQueue.push(() => pointsDef.promise);
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="spreadsheet-points-cell-${task.id}"]`)!);
    });
    await act(async () => {
      const input = container.querySelector(`[data-testid="spreadsheet-points-input-${task.id}"]`)!;
      setInputValue(input, '8');
    });
    await act(async () => {
      const popover = container.querySelector(`[data-testid="spreadsheet-points-popover-${task.id}"]`)!;
      submitForm(popover.querySelector('form')!);
    });
    expect(rpcControls.setTaskPointsCalls).toHaveLength(1);
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.storyPoints).toBe(8);
    await act(async () => {
      pointsDef.reject(new Error('Lỗi lưu điểm'));
      await flushAsync();
    });
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.storyPoints).toBe(3);
    expect(rpcControls.toastCalls).toEqual([{ message: 'Lỗi lưu điểm', kind: 'error' }]);

    rpcControls.toastCalls.length = 0;
    const cycleDef = createDeferred<unknown>();
    rpcControls.setTaskCycleQueue.push(() => cycleDef.promise);
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="spreadsheet-cycle-cell-${task.id}"]`)!);
    });
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="spreadsheet-cycle-option-${CYCLE_1.id}"]`)!);
    });
    expect(rpcControls.setTaskCycleCalls).toHaveLength(1);
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.cycleId).toBe(CYCLE_1.id);
    await act(async () => {
      cycleDef.reject(new Error('Lỗi chuyển chu kỳ'));
      await flushAsync();
    });
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.cycleId).toBeNull();
    expect(rpcControls.toastCalls).toEqual([{ message: 'Lỗi chuyển chu kỳ', kind: 'error' }]);

    // 3) Timeline view: setTaskDates updates BOTH ProjectTimeline and ProjectBoard caches at 0ms, rolls back both, and respects org switch.
    rpcControls.toastCalls.length = 0;
    await act(async () => {
      root.render(wrap('vi', <ProjectDetailView key="timeline-test" initialView="timeline" />));
      await flushAsync();
    });
    expect(rpcControls.lastTimelineDatesHandler).not.toBeNull();

    const datesDef = createDeferred<unknown>();
    rpcControls.setTaskDatesQueue.push(() => datesDef.promise);
    await act(async () => {
      rpcControls.lastTimelineDatesHandler!({
        taskId: task.id,
        startOn: '2026-12-18',
        due: '2026-12-24T00:00:00.000Z',
      });
    });
    expect(rpcControls.setTaskDatesCalls).toHaveLength(1);
    expect(rpcControls.queryClient.getQueryData<ProjectTimeline>(timelineKey)?.tasks[0]?.startOn).toBe('2026-12-18');
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.startOn).toBe('2026-12-18');
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.due).toBe(
      '2026-12-24T00:00:00.000Z',
    );
    await act(async () => {
      datesDef.reject(new Error('Lỗi dời lịch timeline'));
      await flushAsync();
    });
    expect(rpcControls.queryClient.getQueryData<ProjectTimeline>(timelineKey)?.tasks[0]?.startOn).toBe('2026-12-10');
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.startOn).toBe('2026-12-10');
    expect(rpcControls.queryClient.getQueryData<ProjectBoard>(boardKey)?.tasks[0]?.due).toBe(
      '2026-12-15T00:00:00.000Z',
    );
    expect(rpcControls.toastCalls).toEqual([{ message: 'Lỗi dời lịch timeline', kind: 'error' }]);

    // Org switch mid-flight suppresses Timeline rollback, toast, and invalidation.
    rpcControls.toastCalls.length = 0;
    const staleDatesDef = createDeferred<unknown>();
    rpcControls.setTaskDatesQueue.push(() => staleDatesDef.promise);
    const invalidateSpy = vi.spyOn(rpcControls.queryClient, 'invalidateQueries');
    invalidateSpy.mockClear();
    await act(async () => {
      rpcControls.lastTimelineDatesHandler!({
        taskId: task.id,
        startOn: '2026-12-26',
        due: '2026-12-30T00:00:00.000Z',
      });
    });
    await act(async () => {
      rpcControls.queryClient.clear();
      rpcControls.currentOrg = 'org-b';
      invalidateSpy.mockClear();
    });
    await act(async () => {
      staleDatesDef.reject(new Error('org-a timeline error after switch'));
      await flushAsync();
    });
    expect(rpcControls.queryClient.getQueryData(timelineKey)).toBeUndefined();
    expect(rpcControls.queryClient.getQueryData(boardKey)).toBeUndefined();
    expect(rpcControls.toastCalls).toHaveLength(0);
    expect(invalidateSpy).not.toHaveBeenCalled();
    invalidateSpy.mockRestore();
  });

  it('opens hidden Client Portal revision tasks via timeTasksQuery and tasks.get fallback (#8722 Req #6)', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    rpcControls.currentOrg = 'org-a';
    const visibleTask = makeTask({ id: '00000000-0000-4000-8000-000000000101', title: 'Task trên board' });
    const hiddenPortalTask = makeTask({
      id: '00000000-0000-4000-8000-000000000777',
      title: 'Yêu cầu chỉnh sửa Portal',
      priority: 'high',
    });
    const archivedFallbackTaskId = '00000000-0000-4000-8000-000000000888';

    const unfilteredBoardKey = ['projects', 'board', { projectId: PROJECT_ID }];
    const filteredBoardKey = ['projects', 'board', { projectId: PROJECT_ID, milestoneId: MILESTONE_V1.id }];
    // Seed unfiltered board initially without hiddenPortalTask and filtered board with only visibleTask.
    rpcControls.queryClient.setQueryData(unfilteredBoardKey, makeBoard([visibleTask]));
    rpcControls.queryClient.setQueryData(filteredBoardKey, makeBoard([visibleTask]));

    await act(async () => {
      root.render(wrap('vi', <ProjectDetailView key="portal-fallback" initialView="board" />));
      await flushAsync();
    });

    // Activate a board filter (milestoneFilter -> boardFiltered === true), then switch to Portal view.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="project-filter-button"]')!);
    });
    await act(async () => {
      setSelectValue(container.querySelector('[data-testid="project-milestone-filter"]')!, MILESTONE_V1.id);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="project-tabs-more-trigger"]')!);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="view-toggle-portal"]')!);
      await flushAsync();
    });
    expect(rpcControls.lastPortalOpenTask).not.toBeNull();

    // 1) Refetching timeTasksQuery (unfiltered { projectId }) returns hiddenPortalTask -> EditProjectTaskDialog opens.
    rpcControls.boardQueryCalls.length = 0;
    rpcControls.boardQueryQueue.push(async () => makeBoard([visibleTask, hiddenPortalTask]));
    await act(async () => {
      rpcControls.lastPortalOpenTask!(hiddenPortalTask.id);
      await flushAsync();
    });

    expect(rpcControls.boardQueryCalls.some((input) => input.milestoneId === undefined)).toBe(true);
    const dialog1 = container.querySelector('[data-testid="probe-edit-task-dialog"]');
    expect(dialog1).not.toBeNull();
    expect(dialog1?.getAttribute('data-task-id')).toBe(hiddenPortalTask.id);
    expect(dialog1?.getAttribute('data-task-title')).toBe('Yêu cầu chỉnh sửa Portal');

    // 2) When unfiltered board refetch still does not include the task (e.g. truncated/cancelled), falls back to tasks.get.
    rpcControls.boardQueryQueue.push(async () => makeBoard([visibleTask, hiddenPortalTask]));
    rpcControls.tasksGetQueue.push(async () => ({
      task: {
        id: archivedFallbackTaskId,
        title: 'Task lấy qua tasks.get',
        description: 'Chi tiết đầy đủ',
        status: 'cancelled',
        assigneePositionId: null,
        parentTaskId: null,
        tainted: false,
        checkedOut: false,
        due: null,
        checklist: [],
        revision: 9,
        createdAt: '2026-12-12T00:00:00.000Z',
      },
      comments: [],
    }));
    await act(async () => {
      rpcControls.lastPortalOpenTask!(archivedFallbackTaskId);
      await flushAsync();
    });

    expect(rpcControls.tasksGetCalls.some((c) => c.id === archivedFallbackTaskId)).toBe(true);
    const dialog2 = container.querySelector('[data-testid="probe-edit-task-dialog"]');
    expect(dialog2?.getAttribute('data-task-id')).toBe(archivedFallbackTaskId);
    expect(dialog2?.getAttribute('data-task-title')).toBe('Task lấy qua tasks.get');

    // 3) When timeTasksQuery.refetch resolves with error and tasks.get returns null, surfaces the refetch error toast.
    rpcControls.toastCalls.length = 0;
    rpcControls.boardQueryQueue.push(async () => {
      throw new Error('Lỗi tải lại danh sách việc');
    });
    rpcControls.tasksGetQueue.push(async () => null);
    await act(async () => {
      rpcControls.lastPortalOpenTask!('00000000-0000-4000-8000-000000000998');
      await flushAsync();
    });
    expect(rpcControls.toastCalls).toEqual([{ message: 'Lỗi tải lại danh sách việc', kind: 'error' }]);

    // 4) Stale org/epoch switch mid-flight must NOT open stale task or show error toast.
    const staleOpenTaskId = '00000000-0000-4000-8000-000000000999';
    const staleRefetchDef = createDeferred<ProjectBoard>();
    rpcControls.boardQueryQueue.push(() => staleRefetchDef.promise);
    rpcControls.toastCalls.length = 0;

    await act(async () => {
      rpcControls.lastPortalOpenTask!(staleOpenTaskId);
    });
    await act(async () => {
      rpcControls.queryClient.clear();
      rpcControls.currentOrg = 'org-b';
    });
    await act(async () => {
      staleRefetchDef.reject(new Error('org-a stale portal open error'));
      await flushAsync();
    });
    expect(rpcControls.toastCalls).toHaveLength(0);
    expect(container.querySelector('[data-testid="probe-edit-task-dialog"]')?.getAttribute('data-task-id')).not.toBe(
      staleOpenTaskId,
    );
  });
});
