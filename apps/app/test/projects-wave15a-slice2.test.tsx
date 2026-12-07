// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for Wave 15A Slice 2 (Refs #7008):
// Dry-Run simulate contracts, overdue_days condition tightening, ProjectAutomationStudio
// Dry-Run button + preview rendering in vi/en, and configurable Automations project tab prefs.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PROJECT_AUTOMATION_SIMULATE_TASKS_MAX,
  zProjectAutomationSimulateInput,
  zProjectAutomationSimulateResult,
  type ProjectAutomationRuleView,
  type ProjectAutomationSimulateResult,
  type ProjectColumn,
  type ProjectCustomField,
  type ProjectLabel,
  type ProjectMilestone,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  OVERDUE_DAYS_CONDITION_OPS,
  conditionOpsForField,
  draftRowToCondition,
} from '../src/lib/project-automation-templates.ts';
import {
  DEFAULT_PROJECT_NAV_TAB_PREFS,
  PROJECT_NAV_TABS_STORAGE_KEY,
  getProjectAutomationsTabEnabled,
  getProjectNavTabPrefs,
  setProjectAutomationsTabEnabled,
} from '../src/lib/project-nav-prefs.ts';
import { parseProjectViewParam } from '../src/lib/projects.ts';

const queryClientState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  queryClientState.current = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => ({
            queryKey: args && 'input' in args ? [...path, args.input] : path,
            queryFn: () => Promise.reject(new Error('not fetched in SSR test')),
          });
        }
        if (prop === 'mutationOptions') {
          return (opts?: Record<string, unknown>) => ({ mutationFn: () => Promise.resolve({}), ...opts });
        }
        if (prop === 'call') return () => Promise.resolve({});
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { clientForOrg: () => node([]), orpc: node([]), queryClient: queryClientState.current, errorMessage: String };
});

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

const { ProjectAutomationStudio } = await import('../src/components/project-automation-studio.tsx');

const PROJECT_ID = '00000000-0000-4000-8000-000000000301';
const RULE_ID = '00000000-0000-4000-8000-000000000302';
const TASK_ID = '00000000-0000-4000-8000-000000000303';
const COLUMN_ID = '50000000-0000-4000-8000-000000000301';
const LABEL_ID = '60000000-0000-4000-8000-000000000301';
const USER_ID = '70000000-0000-4000-8000-000000000301';
const CYCLE_ID = '80000000-0000-4000-8000-000000000301';
const CUSTOM_FIELD_ID = '90000000-0000-4000-8000-000000000301';
const MILESTONE_ID = '91000000-0000-4000-8000-000000000301';

const COLUMNS: ProjectColumn[] = [
  {
    id: COLUMN_ID,
    projectId: PROJECT_ID,
    name: 'In Progress',
    taskStatus: 'in_progress',
    color: 'primary',
    wipLimit: null,
    sortKey: 'a1',
    createdAt: '2027-05-01T00:00:00.000Z',
    updatedAt: '2027-05-01T00:00:00.000Z',
  },
];

const LABELS: ProjectLabel[] = [
  {
    id: LABEL_ID,
    projectId: PROJECT_ID,
    name: 'VIP',
    colorToken: 'warning',
    description: null,
    createdAt: '2027-05-01T00:00:00.000Z',
  },
];

const MEMBERS = [{ userId: USER_ID, displayName: 'Minh Tran', email: 'minh@example.com' }];
const CYCLES = [{ id: CYCLE_ID, name: 'Sprint 3', status: 'active' }];
const CUSTOM_FIELDS: ProjectCustomField[] = [
  {
    id: CUSTOM_FIELD_ID,
    projectId: PROJECT_ID,
    key: 'segment',
    name: 'Segment',
    fieldType: 'text',
    options: null,
    showOnCard: true,
    showInPortal: false,
    position: 0,
    archivedAt: null,
    createdAt: '2027-05-01T00:00:00.000Z',
    updatedAt: '2027-05-01T00:00:00.000Z',
  },
];
const MILESTONES: ProjectMilestone[] = [
  {
    id: MILESTONE_ID,
    projectId: PROJECT_ID,
    name: 'Q3 Release',
    description: null,
    targetOn: '2027-09-01',
    status: 'open',
    sortKey: '0001',
    createdAt: '2027-05-01T00:00:00.000Z',
    updatedAt: '2027-05-01T00:00:00.000Z',
    taskCount: 2,
    doneTaskCount: 0,
    goals: [],
  },
];

const EXISTING_RULE: ProjectAutomationRuleView = {
  id: RULE_ID,
  projectId: PROJECT_ID,
  name: 'Notify on Urgent VIP',
  description: 'Escalates urgent tasks',
  triggerEvent: 'task.created',
  conditions: [{ field: 'priority', op: 'eq', value: 'urgent' }],
  actions: [
    { type: 'notify_member', target: 'project_owner' },
    { type: 'vy_triage_suggest' },
  ],
  enabled: true,
  aiDrafted: false,
  position: 0,
  createdBy: USER_ID,
  createdAt: '2027-05-02T00:00:00.000Z',
  updatedAt: '2027-05-02T00:00:00.000Z',
};

const SAMPLE_DRY_RUN: ProjectAutomationSimulateResult = {
  evaluatedCount: 50,
  matchedCount: 1,
  truncated: true,
  matches: [
    {
      taskId: TASK_ID,
      key: 'LDY-42',
      title: 'Fix payment webhook retry',
      status: 'in_progress',
      priority: 'urgent',
    },
  ],
  plannedActions: [
    { type: 'notify_member', tier: 1 },
    { type: 'vy_triage_suggest', tier: 2 },
  ],
};

function seedCache() {
  const qc = queryClientState.current;
  qc.clear();
  qc.setQueryData(['ai', 'meter', { module: 'projects' }], {
    scope: null,
    aiOn: true,
    state: 'ok',
    percent: 15,
  });
  qc.setQueryData(['projects', 'automations', 'rulesList', { projectId: PROJECT_ID }], {
    projectId: PROJECT_ID,
    enabledCount: 1,
    maxRules: 25,
    rules: [EXISTING_RULE],
  });
  qc.setQueryData(['projects', 'automations', 'proposalsList', { projectId: PROJECT_ID, limit: 100 }], {
    projectId: PROJECT_ID,
    proposals: [],
  });
  qc.setQueryData(['projects', 'automations', 'runsList', { projectId: PROJECT_ID, limit: 100 }], {
    projectId: PROJECT_ID,
    runs: [],
  });
}

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={queryClientState.current}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

const originalWindow = globalThis.window;

afterEach(() => {
  if (originalWindow === undefined) {
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
    delete (globalThis as Record<string, unknown>).window;
  } else {
    Object.defineProperty(globalThis, 'window', { value: originalWindow, configurable: true, writable: true });
  }
});

describe('Projects Wave 15A Slice 2: Dry-Run Simulator & Automations Tab (Refs #7008)', () => {
  it('validates zProjectAutomationSimulateInput and zProjectAutomationSimulateResult contracts', () => {
    expect(PROJECT_AUTOMATION_SIMULATE_TASKS_MAX).toBe(50);

    const validInput = zProjectAutomationSimulateInput.safeParse({
      projectId: PROJECT_ID,
      triggerEvent: 'task.overdue',
      conditions: [{ field: 'overdue_days', op: 'gte', value: 3 }],
      actions: [{ type: 'notify_member', target: 'project_owner' }],
    });
    expect(validInput.success).toBe(true);

    const emptyActions = zProjectAutomationSimulateInput.safeParse({
      projectId: PROJECT_ID,
      triggerEvent: 'task.created',
      conditions: [],
      actions: [],
    });
    expect(emptyActions.success).toBe(false);

    const validResult = zProjectAutomationSimulateResult.safeParse(SAMPLE_DRY_RUN);
    expect(validResult.success).toBe(true);
  });

  it('tightens overdue_days condition operators and numeric parsing', () => {
    expect(conditionOpsForField('overdue_days')).toEqual(OVERDUE_DAYS_CONDITION_OPS);
    expect(OVERDUE_DAYS_CONDITION_OPS).not.toContain('in');
    expect(OVERDUE_DAYS_CONDITION_OPS).not.toContain('not_in');

    expect(
      draftRowToCondition({ id: 'c1', field: 'overdue_days', op: 'gte', value: '5', customFieldId: '' }),
    ).toEqual({ field: 'overdue_days', op: 'gte', value: 5 });
    expect(
      draftRowToCondition({ id: 'c2', field: 'overdue_days', op: 'in', value: '1, 2', customFieldId: '' }),
    ).toBeNull();
    expect(
      draftRowToCondition({ id: 'c3', field: 'overdue_days', op: 'gte', value: 'abc', customFieldId: '' }),
    ).toBeNull();
    expect(
      draftRowToCondition({ id: 'c4', field: 'overdue_days', op: 'gte', value: '', customFieldId: '' }),
    ).toBeNull();
    expect(
      draftRowToCondition({ id: 'c5', field: 'overdue_days', op: 'is_set', value: '', customFieldId: '' }),
    ).toEqual({ field: 'overdue_days', op: 'is_set' });
  });

  it('renders Dry-Run buttons and preview panel in ProjectAutomationStudio in vi and en', () => {
    for (const locale of ['vi', 'en'] as const) {
      seedCache();
      const html = renderToStaticMarkup(
        wrap(
          locale,
          <ProjectAutomationStudio
            projectId={PROJECT_ID}
            canManage
            canWrite
            columns={COLUMNS}
            labels={LABELS}
            members={MEMBERS}
            cycles={CYCLES}
            customFields={CUSTOM_FIELDS}
            milestones={MILESTONES}
            initialDryRunResult={SAMPLE_DRY_RUN}
            initialDryRunLabel={EXISTING_RULE.name}
            showSummaryHeader
          />,
        ),
      );

      expect(html).toContain('automation-dry-run-btn');
      expect(html).toContain(`automation-rule-dry-run-${RULE_ID}`);
      expect(html).toContain('automation-dry-run-results');
      expect(html).toContain('automation-dry-run-close');
      expect(html).toContain('LDY-42');
      expect(html).toContain('Fix payment webhook retry');
      if (locale === 'vi') {
        expect(html).toContain('Không thay đổi dữ liệu');
        expect(html).toContain('Khớp 1/50 công việc đang mở.');
      } else {
        expect(html).toContain('No changes applied');
        expect(html).toContain('Matched 1 of 50 open tasks.');
      }
    }
  });

  it('parses automations project view param and persists configurable tab prefs with bare-window guard', () => {
    expect(parseProjectViewParam('automations')).toBe('automations');
    expect(DEFAULT_PROJECT_NAV_TAB_PREFS.automations).toBe(true);

    // Bare window without localStorage or dispatchEvent must not throw.
    Object.defineProperty(globalThis, 'window', { value: {}, configurable: true, writable: true });
    expect(getProjectAutomationsTabEnabled()).toBe(true);
    expect(() => setProjectAutomationsTabEnabled(false)).not.toThrow();

    // Window with working localStorage persists toggle cleanly.
    const store = new Map<string, string>();
    const dispatched: string[] = [];
    Object.defineProperty(globalThis, 'window', {
      value: {
        localStorage: {
          getItem: (k: string) => store.get(k) ?? null,
          setItem: (k: string, v: string) => {
            store.set(k, v);
          },
        },
        dispatchEvent: (ev: Event) => {
          dispatched.push(ev.type);
          return true;
        },
      },
      configurable: true,
      writable: true,
    });

    expect(getProjectNavTabPrefs()).toEqual({ automations: true });
    setProjectAutomationsTabEnabled(false);
    expect(store.get(PROJECT_NAV_TABS_STORAGE_KEY)).toBe('{"automations":false}');
    expect(getProjectAutomationsTabEnabled()).toBe(false);
    expect(dispatched.length).toBeGreaterThan(0);

    setProjectAutomationsTabEnabled(true);
    expect(getProjectAutomationsTabEnabled()).toBe(true);
  });
});
