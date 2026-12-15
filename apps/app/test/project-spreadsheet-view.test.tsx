// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted DOM tests for Wave 19C Slice 2 (#8919, Refs #8915):
// Project Spreadsheet (Table) view helpers (column visibility prefs, decimal.js money sorting & rollups,
// multi-group bucketing, non-trapping keyboard nav) and component behaviors (inline title/status/priority/custom-field
// edit, blocked-dependency confirmation, read-only & checkedOut locks, quick-add row, toolbar/shortcuts/saved views).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type MouseEvent, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProjectCustomField,
  ProjectCycle,
  ProjectMilestone,
  ProjectSeat,
  ProjectTaskCard,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  SPREADSHEET_COLS_STORAGE_KEY_PREFIX,
  buildSpreadsheetColumns,
  buildSpreadsheetGroups,
  computeSpreadsheetRollups,
  customFieldColumnId,
  getSpreadsheetColumnVisibility,
  hasCustomSpreadsheetColumnVisibility,
  isSpreadsheetCellNavBlocked,
  parseSpreadsheetColumnVisibility,
  resetSpreadsheetColumnVisibility,
  resolveSpreadsheetGridMove,
  resolveVisibleSpreadsheetColumns,
  setSpreadsheetColumnVisibility,
  sortSpreadsheetTasks,
  toggleSpreadsheetSort,
} from '../src/lib/project-spreadsheet.ts';
import {
  resolveProjectBoardShortcutAction,
  type ShortcutTargetLike,
} from '../src/lib/project-board-shortcuts.ts';
import { DEFAULT_PROJECT_DISPLAY_PREFS } from '../src/lib/project-display-prefs.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'https://app.ludy.vn',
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

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    useParams: () => ({ slug: 'demo-org', id: '00000000-0000-4000-8000-000000000001' }),
    useNavigate: () => vi.fn(),
    useLocation: () => ({ pathname: '/demo-org/projects/00000000-0000-4000-8000-000000000001', searchStr: '' }),
    Link: ({ children, to, ...rest }: { children?: ReactNode; to?: string } & Record<string, unknown>) =>
      createElement('a', { href: to ?? '#', ...rest }, children),
  };
});

// Lightweight controlled-state mocks for Base UI Popover and Dialog in FakeDomNode tests.
vi.mock('@ludy/ui/components/popover', async () => {
  const React = await import('react');
  const PopoverCtx = React.createContext<{ open: boolean; setOpen: (next: boolean) => void }>({
    open: false,
    setOpen: () => undefined,
  });
  return {
    Popover: ({
      open: controlledOpen,
      defaultOpen = false,
      onOpenChange,
      children,
    }: {
      open?: boolean;
      defaultOpen?: boolean;
      onOpenChange?: (next: boolean) => void;
      children?: ReactNode;
    }) => {
      const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen);
      const open = controlledOpen !== undefined ? controlledOpen : uncontrolledOpen;
      const setOpen = (next: boolean) => {
        setUncontrolledOpen(next);
        onOpenChange?.(next);
      };
      return React.createElement(PopoverCtx.Provider, { value: { open, setOpen } }, children);
    },
    PopoverTrigger: ({
      render,
      children,
      onClick,
      ...rest
    }: {
      render?: ReactElement<Record<string, unknown>>;
      children?: ReactNode;
      onClick?: (e: MouseEvent) => void;
    } & Record<string, unknown>) => {
      const { open, setOpen } = React.useContext(PopoverCtx);
      const handleClick = (e: MouseEvent) => {
        onClick?.(e);
        setOpen(!open);
      };
      if (render && React.isValidElement(render)) {
        const prevOnClick = render.props.onClick as ((e: MouseEvent) => void) | undefined;
        return React.cloneElement(
          render,
          {
            ...rest,
            onClick: (e: MouseEvent) => {
              prevOnClick?.(e);
              handleClick(e);
            },
          },
          children ?? (render.props.children as ReactNode),
        );
      }
      return React.createElement('button', { type: 'button', ...rest, onClick: handleClick }, children);
    },
    PopoverContent: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => {
      const { open } = React.useContext(PopoverCtx);
      if (!open) return null;
      return React.createElement('div', { 'data-slot': 'popover-content', ...rest }, children);
    },
    PopoverTitle: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
      React.createElement('div', rest, children),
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
    DialogContent: ({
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
    } & Record<string, unknown>) => {
      const { open } = React.useContext(DialogCtx);
      if (!open) return null;
      return React.createElement('div', { role: 'dialog', 'data-slot': 'dialog-content', ...rest }, children);
    },
    DialogHeader: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
      React.createElement('div', rest, children),
    DialogFooter: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
      React.createElement('div', rest, children),
    DialogTitle: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
      React.createElement('h2', rest, children),
    DialogDescription: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
      React.createElement('p', rest, children),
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
        const prevOnClick = render.props.onClick as ((e: MouseEvent) => void) | undefined;
        return React.cloneElement(
          render,
          {
            ...rest,
            onClick: (e: MouseEvent) => {
              prevOnClick?.(e);
              handleClick(e);
            },
          },
          children ?? (render.props.children as ReactNode),
        );
      }
      return React.createElement('button', { type: 'button', ...rest, onClick: handleClick }, children);
    },
  };
});

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;
function setFakeInputValue(node: FakeDomNode, nextValue: string): void {
  fakeValueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ProjectSpreadsheetView } = await import('../src/components/projects/project-spreadsheet-view.tsx');
const { ProjectWorkToolbar } = await import('../src/components/project-work-toolbar.tsx');
const { ProjectDisplayPanel } = await import('../src/components/project-display-popover.tsx');
const { ProjectShortcutsDialog } = await import('../src/components/project-shortcuts-dialog.tsx');
const { ProjectSavedViewsBar } = await import('../src/components/project-saved-views-bar.tsx');

const PROJECT_ID = '00000000-0000-4000-8000-000000000001';
const CF_BUDGET_ID = '10000000-0000-4000-8000-000000000001';
const CF_HOURS_ID = '10000000-0000-4000-8000-000000000002';
const CF_READY_ID = '10000000-0000-4000-8000-000000000003';
const CF_ARCHIVED_ID = '10000000-0000-4000-8000-000000000004';

const SEAT_MINH: ProjectSeat = {
  id: '00000000-0000-4000-8000-000000000011',
  title: 'Kỹ sư Frontend',
  status: 'active',
  onProject: true,
  holder: { type: 'user', userId: 'u-minh', displayName: 'Minh', email: 'minh@example.com' },
};

const MILESTONE_V1: ProjectMilestone = {
  id: '00000000-0000-4000-8000-000000000201',
  projectId: PROJECT_ID,
  name: 'Ra mắt v1',
  description: null,
  status: 'open',
  targetOn: '2026-12-25',
  sortKey: 'a1',
  taskCount: 2,
  doneTaskCount: 0,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const CYCLE_1: ProjectCycle = {
  id: '00000000-0000-4000-8000-000000000301',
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

const CF_BUDGET: ProjectCustomField = {
  id: CF_BUDGET_ID,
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

const CF_HOURS: ProjectCustomField = {
  id: CF_HOURS_ID,
  projectId: PROJECT_ID,
  key: 'hours',
  name: 'Giờ dự kiến',
  fieldType: 'number',
  options: null,
  showOnCard: false,
  showInPortal: false,
  position: 1,
  archivedAt: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const CF_READY: ProjectCustomField = {
  id: CF_READY_ID,
  projectId: PROJECT_ID,
  key: 'approved',
  name: 'Đã duyệt',
  fieldType: 'checkbox',
  options: null,
  showOnCard: false,
  showInPortal: false,
  position: 2,
  archivedAt: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const CF_ARCHIVED: ProjectCustomField = {
  id: CF_ARCHIVED_ID,
  projectId: PROJECT_ID,
  key: 'legacy',
  name: 'Trường cũ',
  fieldType: 'text',
  options: null,
  showOnCard: false,
  showInPortal: false,
  position: 3,
  archivedAt: '2026-12-02T00:00:00.000Z',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-02T00:00:00.000Z',
};

function sampleTask(overrides: Partial<ProjectTaskCard> = {}): ProjectTaskCard {
  return {
    id: '00000000-0000-4000-8000-000000000101',
    title: 'Lập bảng ngân sách quý IV',
    description: null,
    status: 'todo',
    columnId: null,
    assigneePositionId: SEAT_MINH.id,
    due: '2026-12-28T16:59:00.000Z',
    startOn: null,
    tainted: false,
    checkedOut: false,
    commentCount: 0,
    checklist: [],
    priority: 'high',
    issueType: 'task',
    milestoneId: MILESTONE_V1.id,
    milestoneName: MILESTONE_V1.name,
    labels: [],
    cycleId: CYCLE_1.id,
    storyPoints: 5,
    taskKey: 'LUD-101',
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

function wrap(locale: 'vi' | 'en', node: ReactNode, qc = new QueryClient()): ReactNode {
  return (
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>
  );
}

function mockKeyTarget(overrides: Partial<ShortcutTargetLike> = {}): ShortcutTargetLike {
  return {
    tagName: 'DIV',
    isContentEditable: false,
    getAttribute: () => null,
    closest: () => null,
    ...overrides,
  };
}

describe('Wave 19C Slice 2: pure spreadsheet helpers (#8919)', () => {
  it('builds built-in + active custom field columns and excludes archived fields', () => {
    const cols = buildSpreadsheetColumns([CF_BUDGET, CF_HOURS, CF_ARCHIVED]);
    const ids = cols.map((c) => c.id);
    expect(ids).toContain('key');
    expect(ids).toContain('title');
    expect(ids).toContain('status');
    expect(ids).toContain('priority');
    expect(ids).toContain('issueType');
    expect(ids).toContain('assignee');
    expect(ids).toContain('due');
    expect(ids).toContain('milestone');
    expect(ids).toContain('cycle');
    expect(ids).toContain('points');
    expect(ids).toContain('labels');
    expect(ids).toContain(customFieldColumnId(CF_BUDGET.id));
    expect(ids).toContain(customFieldColumnId(CF_HOURS.id));
    expect(ids).not.toContain(customFieldColumnId(CF_ARCHIVED.id));

    const defaultVisibleIds = resolveVisibleSpreadsheetColumns(cols, {}).map((c) => c.id);
    expect(defaultVisibleIds).toEqual([
      'title',
      'status',
      'priority',
      'assignee',
      'due',
      'milestone',
      customFieldColumnId(CF_BUDGET.id),
      customFieldColumnId(CF_HOURS.id),
    ]);
  });

  it('persists column visibility in localStorage safely, locks title, and resets defaults', () => {
    const store = new Map<string, string>();
    const prevWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
      },
      dispatchEvent: () => true,
    };

    try {
      const cols = buildSpreadsheetColumns([CF_BUDGET]);
      expect(parseSpreadsheetColumnVisibility('not-json')).toEqual({});
      expect(parseSpreadsheetColumnVisibility(JSON.stringify({ title: false, key: true }))).toEqual({ key: true });

      setSpreadsheetColumnVisibility(PROJECT_ID, { key: true, milestone: false, title: false });
      expect(store.get(`${SPREADSHEET_COLS_STORAGE_KEY_PREFIX}${PROJECT_ID}`)).toBe(
        JSON.stringify({ key: true, milestone: false }),
      );
      const saved = getSpreadsheetColumnVisibility(PROJECT_ID);
      expect(saved).toEqual({ key: true, milestone: false });
      expect(hasCustomSpreadsheetColumnVisibility(cols, saved)).toBe(true);

      const visibleIds = resolveVisibleSpreadsheetColumns(cols, saved).map((c) => c.id);
      expect(visibleIds).toContain('title');
      expect(visibleIds).toContain('key');
      expect(visibleIds).not.toContain('milestone');

      resetSpreadsheetColumnVisibility(PROJECT_ID);
      expect(store.has(`${SPREADSHEET_COLS_STORAGE_KEY_PREFIX}${PROJECT_ID}`)).toBe(false);
      expect(hasCustomSpreadsheetColumnVisibility(cols, getSpreadsheetColumnVisibility(PROJECT_ID))).toBe(false);
    } finally {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
  });

  it('sorts money and number custom fields using decimal.js precision without JS Number loss', () => {
    // Values beyond IEEE-754 safe integer precision (2^53) where JS Number would treat them as equal.
    const tHigh = sampleTask({
      id: '00000000-0000-4000-8000-000000000101',
      title: 'High precision B',
      customFields: [
        {
          fieldId: CF_BUDGET.id,
          key: CF_BUDGET.key,
          name: CF_BUDGET.name,
          fieldType: 'money',
          showOnCard: true,
          showInPortal: false,
          textValue: null,
          numericValue: '1000000000000000000.02',
          currencyCode: 'VND',
          dateValue: null,
          boolValue: null,
          optionKeys: null,
        },
      ],
    });
    const tLow = sampleTask({
      id: '00000000-0000-4000-8000-000000000102',
      title: 'High precision A',
      customFields: [
        {
          fieldId: CF_BUDGET.id,
          key: CF_BUDGET.key,
          name: CF_BUDGET.name,
          fieldType: 'money',
          showOnCard: true,
          showInPortal: false,
          textValue: null,
          numericValue: '1000000000000000000.01',
          currencyCode: 'VND',
          dateValue: null,
          boolValue: null,
          optionKeys: null,
        },
      ],
    });
    const tEmpty = sampleTask({
      id: '00000000-0000-4000-8000-000000000103',
      title: 'No budget',
      customFields: [],
    });

    const colId = customFieldColumnId(CF_BUDGET.id);
    const asc = sortSpreadsheetTasks([tEmpty, tHigh, tLow], { columnId: colId, direction: 'asc' }, {
      customFields: [CF_BUDGET],
    });
    expect(asc.map((t) => t.id)).toEqual([tLow.id, tHigh.id, tEmpty.id]);

    const desc = sortSpreadsheetTasks([tEmpty, tLow, tHigh], { columnId: colId, direction: 'desc' }, {
      customFields: [CF_BUDGET],
    });
    expect(desc.map((t) => t.id)).toEqual([tHigh.id, tLow.id, tEmpty.id]);

    expect(toggleSpreadsheetSort(null, colId)).toEqual({ columnId: colId, direction: 'asc' });
    expect(toggleSpreadsheetSort({ columnId: colId, direction: 'asc' }, colId)).toEqual({
      columnId: colId,
      direction: 'desc',
    });
    expect(toggleSpreadsheetSort({ columnId: colId, direction: 'desc' }, colId)).toBeNull();
  });

  it('computes exact decimal.js footer rollups for number & multi-currency money custom fields', () => {
    const tasks = [
      sampleTask({
        id: '00000000-0000-4000-8000-000000000101',
        storyPoints: 3,
        customFields: [
          {
            fieldId: CF_BUDGET.id,
            key: CF_BUDGET.key,
            name: CF_BUDGET.name,
            fieldType: 'money',
            showOnCard: true,
            showInPortal: false,
            textValue: null,
            numericValue: '0.1',
            currencyCode: 'USD',
            dateValue: null,
            boolValue: null,
            optionKeys: null,
          },
          {
            fieldId: CF_HOURS.id,
            key: CF_HOURS.key,
            name: CF_HOURS.name,
            fieldType: 'number',
            showOnCard: false,
            showInPortal: false,
            textValue: null,
            numericValue: '1.5',
            currencyCode: null,
            dateValue: null,
            boolValue: null,
            optionKeys: null,
          },
        ],
      }),
      sampleTask({
        id: '00000000-0000-4000-8000-000000000102',
        storyPoints: 5,
        customFields: [
          {
            fieldId: CF_BUDGET.id,
            key: CF_BUDGET.key,
            name: CF_BUDGET.name,
            fieldType: 'money',
            showOnCard: true,
            showInPortal: false,
            textValue: null,
            numericValue: '0.2',
            currencyCode: 'USD',
            dateValue: null,
            boolValue: null,
            optionKeys: null,
          },
          {
            fieldId: CF_HOURS.id,
            key: CF_HOURS.key,
            name: CF_HOURS.name,
            fieldType: 'number',
            showOnCard: false,
            showInPortal: false,
            textValue: null,
            numericValue: '2.5',
            currencyCode: null,
            dateValue: null,
            boolValue: null,
            optionKeys: null,
          },
        ],
      }),
      sampleTask({
        id: '00000000-0000-4000-8000-000000000103',
        storyPoints: null,
        customFields: [
          {
            fieldId: CF_BUDGET.id,
            key: CF_BUDGET.key,
            name: CF_BUDGET.name,
            fieldType: 'money',
            showOnCard: true,
            showInPortal: false,
            textValue: null,
            numericValue: '1500000',
            currencyCode: 'VND',
            dateValue: null,
            boolValue: null,
            optionKeys: null,
          },
        ],
      }),
    ];

    const rollups = computeSpreadsheetRollups(tasks, [CF_BUDGET, CF_HOURS]);
    expect(rollups.taskCount).toBe(3);
    expect(rollups.totalPoints).toBe(8);
    expect(rollups.pointsTaskCount).toBe(2);

    const hoursRollup = rollups.customFields[CF_HOURS.id];
    expect(hoursRollup).toEqual({
      kind: 'number',
      fieldId: CF_HOURS.id,
      count: 2,
      sum: '4',
      avg: '2',
    });

    const budgetRollup = rollups.customFields[CF_BUDGET.id];
    expect(budgetRollup).toEqual({
      kind: 'money',
      fieldId: CF_BUDGET.id,
      count: 3,
      byCurrency: [
        { currencyCode: 'VND', count: 1, sum: '1500000', avg: '1500000' },
        { currencyCode: 'USD', count: 2, sum: '0.3', avg: '0.15' },
      ],
    });
  });

  it('buckets tasks by displayPrefs.groupBy and navigates keyboard grid without trapping Tab', () => {
    const t1 = sampleTask({ id: '00000000-0000-4000-8000-000000000101', priority: 'urgent', status: 'in_progress' });
    const t2 = sampleTask({ id: '00000000-0000-4000-8000-000000000102', priority: 'low', status: 'done' });

    const { groups } = buildSpreadsheetGroups([t1, t2], {
      groupBy: 'priority',
      showCompleted: true,
      includeCancelled: false,
      showSubIssues: true,
      showEmptyCols: false,
      sort: null,
      groupingContext: {
        seats: [SEAT_MINH],
        milestones: [MILESTONE_V1],
        labels: {
          status: {
            todo: 'Cần làm',
            in_progress: 'Đang làm',
            waiting: 'Chờ duyệt',
            in_review: 'Đang kiểm tra',
            done: 'Hoàn thành',
            cancelled: 'Đã hủy',
          },
          priority: { none: 'Không', low: 'Thấp', medium: 'Trung bình', high: 'Cao', urgent: 'Khẩn cấp' },
          issueType: { task: 'Công việc', bug: 'Lỗi', feature: 'Tính năng', improvement: 'Cải tiến' },
          unassigned: 'Chưa giao',
          noMilestone: 'Không có cột mốc',
          allTasks: 'Tất cả',
        },
      },
    });
    expect(groups.map((g) => g.key)).toEqual(['urgent', 'low']);
    expect(groups[0]?.seedPatch).toEqual({ priority: 'urgent' });

    expect(resolveSpreadsheetGridMove({ row: 0, col: 0 }, 'ArrowDown', { rows: 3, cols: 4 })).toEqual({ row: 1, col: 0 });
    expect(resolveSpreadsheetGridMove({ row: 0, col: 0 }, 'ArrowUp', { rows: 3, cols: 4 })).toEqual({ row: 0, col: 0 });
    expect(resolveSpreadsheetGridMove({ row: 1, col: 2 }, 'ArrowRight', { rows: 3, cols: 4 })).toEqual({ row: 1, col: 3 });
    expect(resolveSpreadsheetGridMove({ row: 1, col: 2 }, 'ArrowLeft', { rows: 3, cols: 4 })).toEqual({ row: 1, col: 1 });
    expect(resolveSpreadsheetGridMove({ row: 1, col: 2 }, 'Tab', { rows: 3, cols: 4 })).toBeNull();

    expect(isSpreadsheetCellNavBlocked(mockKeyTarget({ tagName: 'INPUT' }))).toBe(true);
    expect(isSpreadsheetCellNavBlocked(mockKeyTarget({ tagName: 'BUTTON' }))).toBe(false);
    expect(
      isSpreadsheetCellNavBlocked(
        mockKeyTarget({ closest: (sel) => (sel.includes('popover-content') ? {} : null) }),
      ),
    ).toBe(true);
  });

  it('wires t shortcut for view_table and renders table toggle in toolbar, display panel & saved views bar', () => {
    const bodyTarget = mockKeyTarget({ tagName: 'BODY' });
    expect(resolveProjectBoardShortcutAction({ key: 't', target: bodyTarget })).toBe('view_table');
    expect(resolveProjectBoardShortcutAction({ key: 't', target: mockKeyTarget({ tagName: 'INPUT' }) })).toBeNull();

    const toolbarHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectWorkToolbar
          view="table"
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
          showExportCsv
          exportCsvDisabled={false}
          onExportCsv={() => undefined}
        />,
      ),
    );
    expect(toolbarHtml).toContain('data-testid="view-toggle-table"');
    expect(toolbarHtml).toContain('data-testid="project-inline-search"');
    expect(toolbarHtml).toContain('data-testid="project-export-csv-button"');

    const displayHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectDisplayPanel
          prefs={DEFAULT_PROJECT_DISPLAY_PREFS}
          view="table"
          actions={{
            setGroupBy: () => undefined,
            setSwimlaneBy: () => undefined,
            setShowEmptyCols: () => undefined,
            setShowSubIssues: () => undefined,
            setShowCompleted: () => undefined,
            toggleProperty: () => undefined,
            reset: () => undefined,
          }}
        />,
      ),
    );
    expect(displayHtml).toContain('data-testid="display-group-by"');
    expect(displayHtml).not.toContain('data-testid="display-swimlane-by"');

    const savedViewsQc = new QueryClient();
    savedViewsQc.setQueryData(['projects', 'savedView', 'list', { projectId: PROJECT_ID }], {
      views: [
        {
          id: '00000000-0000-4000-8000-000000000901',
          projectId: PROJECT_ID,
          ownerId: 'u1',
          name: 'Board Default',
          viewMode: 'board',
          filters: {},
          sort: null,
          shared: false,
          mine: true,
          canChange: true,
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      ],
    });
    const savedViewsHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectSavedViewsBar
          slug="demo-org"
          projectId={PROJECT_ID}
          viewMode="table"
          filters={{}}
          sort={null}
          onApply={() => undefined}
        />,
        savedViewsQc,
      ),
    );
    expect(savedViewsHtml).toContain('data-testid="project-saved-view-save"');

    const shortcutsHtml = renderToStaticMarkup(
      wrap('vi', <ProjectShortcutsDialog open onOpenChange={() => undefined} />),
    );
    expect(typeof shortcutsHtml).toBe('string');
  });
});

describe('Wave 19C Slice 2: ProjectSpreadsheetView SSR & mounted DOM (#8919)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    resetSpreadsheetColumnVisibility(PROJECT_ID);
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('locks all inline editors and hides quick-add & checkboxes when read-only or checkedOut', () => {
    const lockedTask = sampleTask({
      id: '00000000-0000-4000-8000-000000000105',
      checkedOut: true,
      customFields: [
        {
          fieldId: CF_BUDGET.id,
          key: CF_BUDGET.key,
          name: CF_BUDGET.name,
          fieldType: 'money',
          showOnCard: true,
          showInPortal: false,
          textValue: null,
          numericValue: '2500000',
          currencyCode: 'VND',
          dateValue: null,
          boolValue: null,
          optionKeys: null,
        },
      ],
    });

    const readOnlyHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectSpreadsheetView
          slug="demo-org"
          projectId={PROJECT_ID}
          tasks={[sampleTask()]}
          seats={[SEAT_MINH]}
          milestones={[MILESTONE_V1]}
          cycles={[CYCLE_1]}
          customFields={[CF_BUDGET, CF_READY]}
          canEdit={false}
          includeCancelled={false}
          creatingTask={false}
          onMoveStatus={() => undefined}
          onCreateTask={() => undefined}
          onEditTask={() => undefined}
        />,
      ),
    );
    expect(readOnlyHtml).toContain('data-testid="project-spreadsheet-table"');
    expect(readOnlyHtml).not.toContain('data-testid="spreadsheet-quick-add-row"');
    expect(readOnlyHtml).not.toContain('data-testid="task-bulk-select"');
    expect(readOnlyHtml).not.toContain('data-testid="spreadsheet-title-trigger-');
    expect(readOnlyHtml).not.toContain('data-testid="spreadsheet-status-cell-');
    expect(readOnlyHtml).not.toContain('data-testid="spreadsheet-cf-cell-');

    const checkedOutHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectSpreadsheetView
          slug="demo-org"
          projectId={PROJECT_ID}
          tasks={[lockedTask]}
          seats={[SEAT_MINH]}
          milestones={[MILESTONE_V1]}
          customFields={[CF_BUDGET]}
          canEdit
          includeCancelled={false}
          creatingTask={false}
          onMoveStatus={() => undefined}
          onCreateTask={() => undefined}
          onEditTask={() => undefined}
        />,
      ),
    );
    expect(checkedOutHtml).toContain(`data-testid="spreadsheet-checked-out-${lockedTask.id}"`);
    expect(checkedOutHtml).not.toContain(`data-testid="spreadsheet-title-trigger-${lockedTask.id}"`);
    expect(checkedOutHtml).not.toContain(`data-testid="spreadsheet-status-cell-${lockedTask.id}"`);
    expect(checkedOutHtml).not.toContain(`data-testid="spreadsheet-cf-cell-${lockedTask.id}-${CF_BUDGET.id}"`);
    expect(checkedOutHtml).toContain('2,500,000 VND');
  });

  it('supports inline title edit, checkbox custom field toggle, blocked status move confirmation, and quick-add row in mounted DOM', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const titleSaves: Array<{ taskId: string; title: string }> = [];
    const statusMoves: Array<{ taskId: string; status: string }> = [];
    const cfSaves: Array<{ taskId: string; fieldId: string; value: unknown }> = [];
    const createdTasks: Array<Record<string, unknown>> = [];

    const blockedTask = sampleTask({
      id: '00000000-0000-4000-8000-000000000101',
      title: 'Nhiệm vụ bị chặn',
      status: 'todo',
      openBlockerCount: 2,
      customFields: [
        {
          fieldId: CF_READY.id,
          key: CF_READY.key,
          name: CF_READY.name,
          fieldType: 'checkbox',
          showOnCard: false,
          showInPortal: false,
          textValue: null,
          numericValue: null,
          currencyCode: null,
          dateValue: null,
          boolValue: false,
          optionKeys: null,
        },
      ],
    });

    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectSpreadsheetView
            slug="demo-org"
            projectId={PROJECT_ID}
            tasks={[blockedTask]}
            seats={[SEAT_MINH]}
            milestones={[MILESTONE_V1]}
            customFields={[CF_READY]}
            displayPrefs={{ ...DEFAULT_PROJECT_DISPLAY_PREFS, groupBy: 'priority' }}
            canEdit
            includeCancelled={false}
            creatingTask={false}
            onMoveStatus={(taskId, status) => statusMoves.push({ taskId, status })}
            onCreateTask={(input, done) => {
              createdTasks.push(input as unknown as Record<string, unknown>);
              done();
            }}
            onEditTask={() => undefined}
            onTitleSaved={(taskId, title) => titleSaves.push({ taskId, title })}
            onCustomFieldSaved={(taskId, fieldId, value) => cfSaves.push({ taskId, fieldId, value })}
          />,
        ),
      );
    });

    // 1. Inline title edit -> submit updates via onTitleSaved.
    const titleTrigger = container.querySelector(`[data-testid="spreadsheet-title-trigger-${blockedTask.id}"]`)!;
    expect(titleTrigger).not.toBeNull();
    await act(async () => {
      titleTrigger.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    const titleInput = container.querySelector(`[data-testid="spreadsheet-title-input-${blockedTask.id}"]`)!;
    expect(titleInput).not.toBeNull();
    await act(async () => {
      setFakeInputValue(titleInput, 'Nhiệm vụ đã đổi tên');
    });
    const titleForm = titleInput.closest('form')!;
    await act(async () => {
      titleForm.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    expect(titleSaves).toEqual([{ taskId: blockedTask.id, title: 'Nhiệm vụ đã đổi tên' }]);

    // 2. Checkbox custom field 1-click toggle saves immediately.
    const cfCheckbox = container.querySelector(
      `[data-testid="spreadsheet-cf-cell-${blockedTask.id}-${CF_READY.id}"]`,
    )!;
    expect(cfCheckbox).not.toBeNull();
    await act(async () => {
      cfCheckbox.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(cfSaves).toEqual([{ taskId: blockedTask.id, fieldId: CF_READY.id, value: { boolValue: true } }]);

    // 3. Blocked status move opens ConfirmDialog before calling onMoveStatus.
    const statusTrigger = container.querySelector(`[data-testid="spreadsheet-status-cell-${blockedTask.id}"]`)!;
    await act(async () => {
      statusTrigger.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    const inProgressOpt = body.querySelector('[data-testid="spreadsheet-status-option-in_progress"]')!;
    expect(inProgressOpt).not.toBeNull();
    await act(async () => {
      inProgressOpt.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(statusMoves).toHaveLength(0);
    // Confirm dialog appears in body with the moveBlockedConfirm label.
    const confirmBtn = body
      .querySelectorAll('button')
      .find((btn) => btn.textContent.trim() === catalog('vi').projects.dependencies.moveBlockedConfirm);
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      confirmBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(statusMoves).toEqual([{ taskId: blockedTask.id, status: 'in_progress' }]);

    // 4. Bottom quick-add row respects active group seed (priority: urgent by default first editable group).
    const quickInput = container.querySelector('[data-testid="spreadsheet-quick-add-input"]')!;
    expect(quickInput).not.toBeNull();
    await act(async () => {
      setFakeInputValue(quickInput, 'Công việc tạo nhanh từ bảng');
    });
    const quickForm = quickInput.closest('form')!;
    await act(async () => {
      quickForm.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    expect(createdTasks).toHaveLength(1);
    expect(createdTasks[0]).toMatchObject({
      title: 'Công việc tạo nhanh từ bảng',
      status: 'todo',
      priority: 'urgent',
    });
  });
});
