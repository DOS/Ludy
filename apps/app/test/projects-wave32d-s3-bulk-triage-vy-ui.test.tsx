// SPDX-License-Identifier: AGPL-3.0-only
// Frontend SSR & mounted FakeDomNode unit tests for Wave 32D Slice 3 (#10296):
// Metered @Vy Bulk Triage Helper on Multi-Select Bar (ProjectBulkTriageVyPanel + ProjectBulkActionBar).
// Covers:
//   - VI/EN i18n parity for projects.bulkTriageVy.*, aiMeter.features.projects_bulk_triage_suggest,
//     and commands.projects.task.bulk_triage_source; zero em dashes; zero "Hỏi <name>"; {gm} placeholder.
//   - SSR markup & >= 44px mobile touch targets (min-h-11); disabled states for overCap (>50) and projectArchived.
//   - Trigger invokes projects.task.vyBulkTriageSuggest, renders ProposalSurface + CoworkerAttribution (gm),
//     human-readable chips, reason, mixedTaskWarning, checkedOutCount warning, with ZERO auto-mutation.
//   - "Điền vào thanh chọn" stages proposed fields into ProjectBulkActionBar controls without mutating.
//   - "Áp dụng ngay" triggers existing optimistic bulkUpdate (0ms board patch + rollback on failure).
//   - Fallback notices & provenance badges for off, paused, budget, busy, refused, and zero-fields hint.
//   - Stale responses strictly discarded on selection change, project change, org switch, and cache-epoch bump.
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
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProjectBoard,
  ProjectBulkTriageSuggestResult,
  ProjectColumn,
  ProjectCycle,
  ProjectLabel,
  ProjectMilestone,
  ProjectSeat,
  ProjectTaskCard,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';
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

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  currentOrg: 'org-a' as string | null,
  suggestCalls: [] as Array<{ slug: string; input: Record<string, unknown> }>,
  bulkUpdateCalls: [] as Array<{ slug: string; input: Record<string, unknown> }>,
  suggestQueue: [] as Array<(input: Record<string, unknown>) => Promise<ProjectBulkTriageSuggestResult>>,
  bulkUpdateQueue: [] as Array<(input: Record<string, unknown>) => Promise<{ updatedCount: number }>>,
  toasts: [] as Array<{ message: string; kind: string | undefined }>,
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, kind?: string) => {
    state.toasts.push({ message, kind });
  },
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY, gcTime: Number.POSITIVE_INFINITY },
      mutations: { retry: false },
    },
  });

  const makeOrgClient = (slug: string) => ({
    projects: {
      task: {
        vyBulkTriageSuggest: async (input: Record<string, unknown>) => {
          state.suggestCalls.push({ slug, input });
          const next = state.suggestQueue.shift();
          if (next) return next(input);
          return Promise.reject(new Error('No suggest handler queued'));
        },
        bulkUpdate: async (input: Record<string, unknown>) => {
          state.bulkUpdateCalls.push({ slug, input });
          const next = state.bulkUpdateQueue.shift();
          if (next) return next(input);
          const ids = Array.isArray(input.taskIds) ? input.taskIds : [];
          return { updatedCount: ids.length };
        },
      },
    },
  });

  const orpcNode = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string | symbol) => {
        if (typeof prop === 'symbol' || prop === 'then' || prop === 'catch' || prop === 'finally') {
          return undefined;
        }
        if (prop === 'key') return () => path;
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: [...path, opts?.input ?? {}],
            queryFn: () => Promise.resolve(null),
            enabled: false,
          });
        }
        return orpcNode([...path, prop]);
      },
    });

  return {
    orpc: orpcNode([]),
    client: makeOrgClient('org-a'),
    clientForOrg: (slug: string) => makeOrgClient(slug),
    queryClient: state.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => state.currentOrg,
    setCurrentOrg: (slug: string | null) => {
      state.currentOrg = slug;
    },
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

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ProjectBulkActionBar } = await import('../src/components/project-bulk-action-bar.tsx');

const PROJECT_ID = '00000000-0000-4000-8000-000000000001';
const PROJECT_ID_2 = '00000000-0000-4000-8000-000000000002';
const TASK_1 = '00000000-0000-4000-8000-000000000101';
const TASK_2 = '00000000-0000-4000-8000-000000000102';
const TASK_3 = '00000000-0000-4000-8000-000000000103';

const COL_TODO: ProjectColumn = {
  id: '00000000-0000-4000-8000-000000000201',
  projectId: PROJECT_ID,
  name: 'Cần làm',
  taskStatus: 'todo',
  sortKey: 'a',
  wipLimit: null,
  color: 'neutral',
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
};
const COL_DOING: ProjectColumn = {
  id: '00000000-0000-4000-8000-000000000202',
  projectId: PROJECT_ID,
  name: 'Đang làm',
  taskStatus: 'in_progress',
  sortKey: 'b',
  wipLimit: null,
  color: 'primary',
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
};
const SEAT_MINH: ProjectSeat = {
  id: '00000000-0000-4000-8000-000000000301',
  title: 'Kỹ sư Frontend',
  status: 'active',
  onProject: true,
  holder: { type: 'user', userId: 'u-1', displayName: 'Minh', email: 'minh@example.com' },
};
const MILESTONE_V1: ProjectMilestone = {
  id: '00000000-0000-4000-8000-000000000401',
  projectId: PROJECT_ID,
  name: 'Ra mắt v1',
  description: null,
  status: 'open',
  targetOn: '2026-12-30',
  sortKey: 'a',
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
  taskCount: 2,
  doneTaskCount: 0,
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
  startedAt: '2026-12-01T00:00:00Z',
  completedAt: null,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
  totalTasks: 2,
  openTasks: 2,
  doneTasks: 0,
  cancelledTasks: 0,
  totalPoints: 4,
  donePoints: 0,
};
const LABEL_BUG: ProjectLabel = {
  id: '00000000-0000-4000-8000-000000000601',
  projectId: PROJECT_ID,
  name: 'Lỗi',
  colorToken: 'destructive',
  description: null,
  createdAt: '2026-12-01T00:00:00Z',
};
const LABEL_MOBILE: ProjectLabel = {
  id: '00000000-0000-4000-8000-000000000602',
  projectId: PROJECT_ID,
  name: 'Di động',
  colorToken: 'label-blue',
  description: null,
  createdAt: '2026-12-01T00:00:00Z',
};

function makeTask(id: string, overrides: Partial<ProjectTaskCard> = {}): ProjectTaskCard {
  return {
    id,
    projectTaskId: `pt-${id}`,
    title: `Task ${id.slice(-3)}`,
    description: null,
    status: 'todo',
    columnId: COL_TODO.id,
    priority: 'low',
    issueType: 'task',
    storyPoints: null,
    startOn: null,
    due: null,
    assigneePositionId: null,
    milestoneId: null,
    milestoneName: null,
    cycleId: null,
    labels: [],
    customFields: [],
    parentTaskId: null,
    subIssueCount: 0,
    subIssueDoneCount: 0,
    revision: 1,
    tainted: false,
    checkedOut: false,
    commentCount: 0,
    attachmentCount: 0,
    createdAt: '2026-12-01T00:00:00Z',
    addedAt: '2026-12-01T00:00:00Z',
    checklist: [],
    ...overrides,
  };
}

function makeBoard(tasks: ProjectTaskCard[]): ProjectBoard {
  return {
    project: {
      id: PROJECT_ID,
      name: 'Web Bán Hàng',
      description: null,
      status: 'active',
      visibility: 'org',
      cyclesEnabled: true,
      canWrite: true,
      canManage: true,
    },
    columns: [COL_TODO, COL_DOING],
    milestones: [MILESTONE_V1],
    labels: [LABEL_BUG, LABEL_MOBILE],
    customFields: [],
    tasks,
  } as unknown as ProjectBoard;
}

function makeSuggestResult(
  overrides: Partial<ProjectBulkTriageSuggestResult> = {},
): ProjectBulkTriageSuggestResult {
  return {
    projectId: PROJECT_ID,
    locale: 'vi',
    taskCount: 2,
    checkedOutCount: 1,
    proposal: {
      columnId: COL_DOING.id,
      priority: 'urgent',
      issueType: 'bug',
      assigneePositionId: SEAT_MINH.id,
      milestoneId: MILESTONE_V1.id,
      cycleId: CYCLE_1.id,
      addLabelIds: [LABEL_BUG.id, LABEL_MOBILE.id],
      reason: 'Cả hai công việc đều phản ánh lỗi cần xử lý khẩn cấp trong Sprint 1.',
      mixedTaskWarning: 'Một số công việc có trạng thái khác nhau; hãy rà soát trước khi áp dụng.',
    },
    source: 'ai',
    aiState: 'used',
    tainted: true,
    humanApprovalRequired: true,
    ...overrides,
  };
}

function wrap(el: ReactElement, locale: 'vi' | 'en' = 'vi') {
  return (
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {el}
      </IntlProvider>
    </QueryClientProvider>
  );
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
}

function getNodeSelectValue(node: FakeDomNode | null): string | undefined {
  if (!node) return undefined;
  const select = node.tagName === 'SELECT' ? node : node.querySelector('select');
  return select ? String((select as unknown as { value?: unknown }).value ?? select.getAttribute('value') ?? '') : undefined;
}

async function flushAsync(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

describe('Wave 32D Slice 3: Metered @Vy Bulk Triage Helper UI (#10296)', () => {
  let domHarness: ReturnType<typeof createScopedDomHarness>;
  let container: FakeDomNode;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    state.currentOrg = 'org-a';
    state.suggestCalls = [];
    state.bulkUpdateCalls = [];
    state.suggestQueue = [];
    state.bulkUpdateQueue = [];
    state.toasts = [];
    state.client.clear();
    domHarness = createScopedDomHarness();
    const body = domHarness.installScopedDom();
    container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('has strict VI/EN i18n parity, {gm} placeholders, zero em dashes, and zero forbidden wording', () => {
    const viVy = viMessages.projects.bulkTriageVy;
    const enVy = en.projects.bulkTriageVy;
    expect(Object.keys(viVy).sort()).toEqual(Object.keys(enVy).sort());

    for (const [key, val] of Object.entries(viVy)) {
      expect(val.trim().length, `vi bulkTriageVy.${key}`).toBeGreaterThan(0);
      expect(val, `vi em dash in ${key}`).not.toContain('\u2014');
      expect(val, `vi forbidden "Hỏi <name>" in ${key}`).not.toMatch(/^Hỏi\s+(?:Ly|Uy|Dy|My|Ty|Vy)\b/i);
      expect(val, `vi forbidden assistant word in ${key}`).not.toMatch(/trợ\s+lý|assistant/i);
    }
    for (const [key, val] of Object.entries(enVy)) {
      expect(val.trim().length, `en bulkTriageVy.${key}`).toBeGreaterThan(0);
      expect(val, `en em dash in ${key}`).not.toContain('\u2014');
      expect(val, `en forbidden assistant word in ${key}`).not.toMatch(/assistant/i);
    }

    expect(viVy.triggerBtn).toContain('{gm}');
    expect(enVy.triggerBtn).toContain('{gm}');
    expect(viMessages.aiMeter.features.projects_bulk_triage_suggest).toContain('{gm}');
    expect(en.aiMeter.features.projects_bulk_triage_suggest).toContain('{gm}');
    expect(viMessages.commands.projects.task.bulk_triage_source).toContain('{gm}');
    expect(en.commands.projects.task.bulk_triage_source).toContain('{gm}');
  });

  it('renders SSR markup with >= 44px touch target and disables trigger when overCap (>50) or projectArchived', () => {
    const activeHtml = renderToStaticMarkup(
      wrap(
        <ProjectBulkActionBar
          slug="org-a"
          projectId={PROJECT_ID}
          selectedTaskIds={[TASK_1, TASK_2]}
          columns={[COL_TODO, COL_DOING]}
          seats={[SEAT_MINH]}
          milestones={[MILESTONE_V1]}
          cycles={[CYCLE_1]}
          labels={[LABEL_BUG, LABEL_MOBILE]}
          cyclesEnabled={true}
          onClearSelection={() => undefined}
        />,
      ),
    );
    expect(activeHtml).toContain('@Vy gợi ý phân loại');
    expect(activeHtml).toContain('bulk-vy-suggest-btn');
    expect(activeHtml).toContain('min-h-11');

    const archivedHtml = renderToStaticMarkup(
      wrap(
        <ProjectBulkActionBar
          slug="org-a"
          projectId={PROJECT_ID}
          selectedTaskIds={[TASK_1]}
          columns={[COL_TODO]}
          seats={[SEAT_MINH]}
          milestones={[]}
          cycles={[]}
          labels={[]}
          cyclesEnabled={false}
          projectArchived={true}
          onClearSelection={() => undefined}
        />,
      ),
    );
    expect(archivedHtml).toMatch(/data-testid="bulk-vy-suggest-btn"[^>]*disabled/);

    const fiftyOneIds = Array.from(
      { length: 51 },
      (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
    );
    const overCapHtml = renderToStaticMarkup(
      wrap(
        <ProjectBulkActionBar
          slug="org-a"
          projectId={PROJECT_ID}
          selectedTaskIds={fiftyOneIds}
          columns={[COL_TODO]}
          seats={[SEAT_MINH]}
          milestones={[]}
          cycles={[]}
          labels={[]}
          cyclesEnabled={false}
          onClearSelection={() => undefined}
        />,
      ),
    );
    expect(overCapHtml).toMatch(/data-testid="bulk-vy-suggest-btn"[^>]*disabled/);
  });

  it('fetches Vy proposal with zero auto-mutation, stages into bulk bar controls, and applies optimistically with rollback', async () => {
    const boardKey = ['projects', 'board', { projectId: PROJECT_ID }];
    state.client.setQueryData(boardKey, makeBoard([makeTask(TASK_1), makeTask(TASK_2)]));

    const onClearSelection = vi.fn();
    state.suggestQueue.push(async () => makeSuggestResult());

    await act(async () => {
      root.render(
        wrap(
          <ProjectBulkActionBar
            slug="org-a"
            projectId={PROJECT_ID}
            selectedTaskIds={[TASK_1, TASK_2]}
            columns={[COL_TODO, COL_DOING]}
            seats={[SEAT_MINH]}
            milestones={[MILESTONE_V1]}
            cycles={[CYCLE_1]}
            labels={[LABEL_BUG, LABEL_MOBILE]}
            cyclesEnabled={true}
            onClearSelection={onClearSelection}
          />,
        ),
      );
    });

    // 1. Trigger Vy suggestion -> zero bulkUpdate calls (proposal-only).
    await act(async () => {
      clickNode(container.querySelector('[data-testid="bulk-vy-suggest-btn"]')!);
      await flushAsync();
    });

    expect(state.suggestCalls).toHaveLength(1);
    expect(state.suggestCalls[0]).toEqual({
      slug: 'org-a',
      input: { projectId: PROJECT_ID, taskIds: [TASK_1, TASK_2], locale: 'vi' },
    });
    expect(state.bulkUpdateCalls).toHaveLength(0);

    const surface = container.querySelector('[data-testid="bulk-vy-proposal-surface"]');
    expect(surface).not.toBeNull();
    expect(container.querySelector('[data-testid="bulk-vy-badge"]')?.textContent).toContain('Vy AI');
    expect(container.querySelector('[data-testid="bulk-vy-proposed-chips"]')?.textContent).toContain('Đang làm');
    expect(container.querySelector('[data-testid="bulk-vy-proposed-chips"]')?.textContent).toContain('Lỗi, Di động');
    expect(container.querySelector('[data-testid="bulk-vy-reason"]')?.textContent).toContain('Sprint 1');
    expect(container.querySelector('[data-testid="bulk-vy-mixed-warning"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="bulk-vy-checked-out-warning"]')?.textContent).toContain('1');

    // 2. Stage into bulk bar controls -> populates selects with zero bulkUpdate calls.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="bulk-vy-stage-btn"]')!);
      await flushAsync();
    });

    expect(state.bulkUpdateCalls).toHaveLength(0);
    expect(container.querySelector('[data-testid="bulk-vy-proposal-surface"]')).toBeNull();
    expect(getNodeSelectValue(container.querySelector('[data-testid="bulk-column-select"]'))).toBe(COL_DOING.id);
    expect(getNodeSelectValue(container.querySelector('[data-testid="bulk-priority-select"]'))).toBe('urgent');
    expect(getNodeSelectValue(container.querySelector('[data-testid="bulk-issue-type-select"]'))).toBe('bug');
    expect(getNodeSelectValue(container.querySelector('[data-testid="bulk-assignee-select"]'))).toBe(SEAT_MINH.id);
    expect(getNodeSelectValue(container.querySelector('[data-testid="bulk-milestone-select"]'))).toBe(MILESTONE_V1.id);
    expect(getNodeSelectValue(container.querySelector('[data-testid="bulk-cycle-select"]'))).toBe(CYCLE_1.id);
    expect(state.toasts.some((item) => item.kind === 'success')).toBe(true);

    // 3. Re-trigger Vy and click "Áp dụng ngay" -> optimistic 0ms patch + rollback on error.
    state.suggestQueue.push(async () => makeSuggestResult());
    await act(async () => {
      clickNode(container.querySelector('[data-testid="bulk-vy-suggest-btn"]')!);
      await flushAsync();
    });

    const failBulk = createDeferred<{ updatedCount: number }>();
    state.bulkUpdateQueue.push(() => failBulk.promise);

    await act(async () => {
      clickNode(container.querySelector('[data-testid="bulk-vy-apply-btn"]')!);
    });

    expect(state.bulkUpdateCalls).toHaveLength(1);
    expect(
      state.client.getQueryData<ProjectBoard>(boardKey)?.tasks.map((t) => t.priority),
    ).toEqual(['urgent', 'urgent']);

    await act(async () => {
      failBulk.reject(new Error('TASK_CHECKED_OUT'));
      await flushAsync();
    });

    expect(
      state.client.getQueryData<ProjectBoard>(boardKey)?.tasks.map((t) => t.priority),
    ).toEqual(['low', 'low']);
    expect(onClearSelection).not.toHaveBeenCalled();

    // 4. Dismiss clears proposal cleanly.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="bulk-vy-dismiss-btn"]')!);
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="bulk-vy-proposal-surface"]')).toBeNull();
  });

  it('shows deterministic fallback badges and notices for off/paused/budget/busy/refused and disables actions when empty', async () => {
    const states = [
      { aiState: 'off', fallbackReason: 'ai_off' },
      { aiState: 'paused', fallbackReason: 'paused' },
      { aiState: 'budget', fallbackReason: 'budget_exceeded' },
      { aiState: 'busy', fallbackReason: 'busy' },
      { aiState: 'refused', fallbackReason: 'refused' },
    ] as const;

    for (const { aiState, fallbackReason } of states) {
      state.suggestQueue.push(async () =>
        makeSuggestResult({
          source: 'deterministic',
          aiState,
          fallbackReason,
          checkedOutCount: 0,
          proposal: {
            columnId: null,
            priority: null,
            issueType: null,
            assigneePositionId: null,
            milestoneId: null,
            cycleId: null,
            addLabelIds: [],
            reason: 'Chưa có trường chung nổi bật.',
            mixedTaskWarning: null,
          },
        }),
      );

      await act(async () => {
        root.render(
          wrap(
            <ProjectBulkActionBar
              slug="org-a"
              projectId={PROJECT_ID}
              selectedTaskIds={[TASK_1]}
              columns={[COL_TODO]}
              seats={[SEAT_MINH]}
              milestones={[]}
              cycles={[]}
              labels={[]}
              cyclesEnabled={false}
              onClearSelection={() => undefined}
            />,
          ),
        );
      });

      await act(async () => {
        clickNode(container.querySelector('[data-testid="bulk-vy-suggest-btn"]')!);
        await flushAsync();
      });

      expect(container.querySelector('[data-testid="bulk-vy-badge"]')?.textContent, aiState).toContain('Mẫu chuẩn');
      expect(container.querySelector('[data-testid="bulk-vy-fallback-notice"]')?.textContent?.length, aiState).toBeGreaterThan(0);
      expect(container.querySelector('[data-testid="bulk-vy-no-fields-hint"]'), aiState).not.toBeNull();
      expect(container.querySelector('[data-testid="bulk-vy-stage-btn"]')?.getAttribute('disabled'), aiState).not.toBeNull();
      expect(container.querySelector('[data-testid="bulk-vy-apply-btn"]')?.getAttribute('disabled'), aiState).not.toBeNull();

      await act(async () => {
        clickNode(container.querySelector('[data-testid="bulk-vy-dismiss-btn"]')!);
        await flushAsync();
      });
    }
  });

  it('discards stale in-flight responses on selection change, project change, org switch, and cache-epoch bump', async () => {
    const renderBar = (props: { slug?: string; projectId?: string; selectedTaskIds?: string[] }) =>
      root.render(
        wrap(
          <ProjectBulkActionBar
            slug={props.slug ?? 'org-a'}
            projectId={props.projectId ?? PROJECT_ID}
            selectedTaskIds={props.selectedTaskIds ?? [TASK_1, TASK_2]}
            columns={[COL_TODO, COL_DOING]}
            seats={[SEAT_MINH]}
            milestones={[MILESTONE_V1]}
            cycles={[CYCLE_1]}
            labels={[LABEL_BUG]}
            cyclesEnabled={true}
            onClearSelection={() => undefined}
          />,
        ),
      );

    // A) Selection change mid-flight discards stale response.
    const selDef = createDeferred<ProjectBulkTriageSuggestResult>();
    state.suggestQueue.push(() => selDef.promise);
    await act(async () => {
      renderBar({ selectedTaskIds: [TASK_1, TASK_2] });
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="bulk-vy-suggest-btn"]')!);
    });
    await act(async () => {
      renderBar({ selectedTaskIds: [TASK_1, TASK_3] });
    });
    await act(async () => {
      selDef.resolve(makeSuggestResult());
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="bulk-vy-proposal-surface"]')).toBeNull();

    // B) Project change mid-flight discards stale response.
    const projDef = createDeferred<ProjectBulkTriageSuggestResult>();
    state.suggestQueue.push(() => projDef.promise);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="bulk-vy-suggest-btn"]')!);
    });
    await act(async () => {
      renderBar({ projectId: PROJECT_ID_2, selectedTaskIds: [TASK_1, TASK_3] });
    });
    await act(async () => {
      projDef.resolve(makeSuggestResult());
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="bulk-vy-proposal-surface"]')).toBeNull();

    // C) Org switch mid-flight discards stale response.
    const orgDef = createDeferred<ProjectBulkTriageSuggestResult>();
    state.suggestQueue.push(() => orgDef.promise);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="bulk-vy-suggest-btn"]')!);
    });
    await act(async () => {
      state.currentOrg = 'org-b';
      orgDef.resolve(makeSuggestResult());
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="bulk-vy-proposal-surface"]')).toBeNull();

    // D) Cache-epoch bump mid-flight discards stale response.
    state.currentOrg = 'org-a';
    const epochDef = createDeferred<ProjectBulkTriageSuggestResult>();
    state.suggestQueue.push(() => epochDef.promise);
    await act(async () => {
      renderBar({ slug: 'org-a', projectId: PROJECT_ID, selectedTaskIds: [TASK_1] });
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="bulk-vy-suggest-btn"]')!);
    });
    await act(async () => {
      bumpCacheEpoch(state.client);
      epochDef.resolve(makeSuggestResult());
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="bulk-vy-proposal-surface"]')).toBeNull();
  });
});
