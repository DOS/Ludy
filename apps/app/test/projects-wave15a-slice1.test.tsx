// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for Wave 15A Slice 1 (Refs #7007):
// 6 SME starter templates, multi-condition / multi-action draft round-trips,
// Tier 1 / Tier 2 classification, and ProjectAutomationStudio SSR rendering in vi and en.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import {
  zProjectAutomationAction,
  zProjectAutomationCondition,
  zProjectAutomationRuleCreateFields,
  type ProjectAutomationAction,
  type ProjectAutomationCondition,
  type ProjectAutomationRuleDraft,
  type ProjectAutomationRuleView,
  type ProjectColumn,
  type ProjectCustomField,
  type ProjectLabel,
  type ProjectMilestone,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  PROJECT_AUTOMATION_STARTER_TEMPLATES,
  actionTier,
  actionToDraftRow,
  buildStarterRuleInput,
  conditionToDraftRow,
  draftRowToAction,
  draftRowToCondition,
} from '../src/lib/project-automation-templates.ts';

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

const PROJECT_ID = '00000000-0000-4000-8000-000000000201';
const RULE_ID = '00000000-0000-4000-8000-000000000202';
const COLUMN_ID = '50000000-0000-4000-8000-000000000201';
const LABEL_ID = '60000000-0000-4000-8000-000000000201';
const USER_ID = '70000000-0000-4000-8000-000000000201';
const CYCLE_ID = '80000000-0000-4000-8000-000000000201';
const CUSTOM_FIELD_ID = '90000000-0000-4000-8000-000000000201';
const MILESTONE_ID = '91000000-0000-4000-8000-000000000201';

const COLUMNS: ProjectColumn[] = [
  {
    id: COLUMN_ID,
    projectId: PROJECT_ID,
    name: 'Done',
    taskStatus: 'done',
    color: 'success',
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
    name: 'urgent',
    colorToken: 'destructive',
    description: null,
    createdAt: '2027-05-01T00:00:00.000Z',
  },
];

const MEMBERS = [{ userId: USER_ID, displayName: 'Lan Pham', email: 'lan@example.com' }];
const CYCLES = [{ id: CYCLE_ID, name: 'Sprint 2', status: 'active' }];
const CUSTOM_FIELDS: ProjectCustomField[] = [
  {
    id: CUSTOM_FIELD_ID,
    projectId: PROJECT_ID,
    key: 'customer_tier',
    name: 'Customer Tier',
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
    name: 'Pilot Go-Live',
    description: null,
    targetOn: '2027-08-01',
    status: 'open',
    sortKey: '0001',
    createdAt: '2027-05-01T00:00:00.000Z',
    updatedAt: '2027-05-01T00:00:00.000Z',
    taskCount: 3,
    doneTaskCount: 1,
    goals: [],
  },
];

const EXISTING_RULE: ProjectAutomationRuleView = {
  id: RULE_ID,
  projectId: PROJECT_ID,
  name: 'Urgent Bug Escalation',
  description: 'Alerts owner and tags urgent bugs',
  triggerEvent: 'task.created',
  conditions: [
    { field: 'issue_type', op: 'eq', value: 'bug' },
    { field: 'priority', op: 'eq', value: 'urgent' },
  ],
  actions: [
    { type: 'notify_member', target: 'project_owner' },
    { type: 'add_label', labelId: LABEL_ID },
  ],
  enabled: true,
  aiDrafted: false,
  position: 0,
  createdBy: USER_ID,
  createdAt: '2027-05-02T00:00:00.000Z',
  updatedAt: '2027-05-02T00:00:00.000Z',
};

const VY_DRAFT: ProjectAutomationRuleDraft = {
  name: 'Triage new requests with Vy',
  description: 'Suggests labels and priority on new triage items',
  triggerEvent: 'triage.received',
  conditions: [{ field: 'priority', op: 'is_empty' }],
  actions: [{ type: 'vy_triage_suggest' }],
  reason: 'Speeds up SME intake while keeping human approval',
  tainted: true,
};

function seedCache() {
  const qc = queryClientState.current;
  qc.clear();
  qc.setQueryData(['ai', 'meter', { module: 'projects' }], {
    scope: null,
    aiOn: true,
    state: 'ok',
    percent: 20,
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

describe('Projects Wave 15A Slice 1 Automation Studio & Templates (Refs #7007)', () => {
  it('builds schema-valid rule create payloads for all 17 starter templates in vi and en', () => {
    expect(PROJECT_AUTOMATION_STARTER_TEMPLATES).toHaveLength(17);

    for (const locale of ['vi', 'en'] as const) {
      for (const tpl of PROJECT_AUTOMATION_STARTER_TEMPLATES) {
        const input = buildStarterRuleInput(tpl.id, {
          projectId: PROJECT_ID,
          locale,
          columns: COLUMNS,
          labels: LABELS,
          ownerUserId: USER_ID,
        });
        const parsed = zProjectAutomationRuleCreateFields.safeParse(input);
        expect(parsed.success, `Template ${tpl.id} (${locale}) should be valid`).toBe(true);
        expect(input.name.trim().length).toBeGreaterThan(0);
        expect(input.triggerEvent).toBe(tpl.triggerEvent);
      }
    }

    const goalRiskRule = buildStarterRuleInput('goal_at_risk_alert', {
      projectId: PROJECT_ID,
      locale: 'vi',
    });
    expect(goalRiskRule.triggerEvent).toBe('goal.health_changed');
    expect(goalRiskRule.conditions).toEqual([{ field: 'goal_health', op: 'in', value: ['at_risk', 'off_track'] }]);
    expect(goalRiskRule.actions).toEqual([{ type: 'notify_member', target: 'project_owner' }]);

    const cycleStartRule = buildStarterRuleInput('cycle_started_kickoff', {
      projectId: PROJECT_ID,
      locale: 'vi',
    });
    expect(cycleStartRule.triggerEvent).toBe('cycle.started');
    expect(cycleStartRule.conditions).toEqual([]);
    expect(cycleStartRule.actions).toHaveLength(2);
    expect(cycleStartRule.actions[0]?.type).toBe('create_task');

    const milestoneDoneRule = buildStarterRuleInput('milestone_completed_notify', {
      projectId: PROJECT_ID,
      locale: 'vi',
    });
    expect(milestoneDoneRule.triggerEvent).toBe('milestone.completed');
    expect(milestoneDoneRule.conditions).toEqual([]);
    expect(milestoneDoneRule.actions).toEqual([{ type: 'notify_member', target: 'project_owner' }]);

    const budgetAlertRuleVi = buildStarterRuleInput('budget_threshold_alert', {
      projectId: PROJECT_ID,
      locale: 'vi',
    });
    expect(budgetAlertRuleVi.triggerEvent).toBe('budget.threshold_crossed');
    expect(budgetAlertRuleVi.conditions).toEqual([]);
    expect(budgetAlertRuleVi.actions).toEqual([{ type: 'notify_member', target: 'project_owner' }]);
    expect(budgetAlertRuleVi.description).not.toContain('\u2014');

    const budgetAlertRuleEn = buildStarterRuleInput('budget_threshold_alert', {
      projectId: PROJECT_ID,
      locale: 'en',
    });
    expect(budgetAlertRuleEn.triggerEvent).toBe('budget.threshold_crossed');
    expect(budgetAlertRuleEn.conditions).toEqual([]);
    expect(budgetAlertRuleEn.actions).toEqual([{ type: 'notify_member', target: 'project_owner' }]);
    expect(budgetAlertRuleEn.description).not.toContain('\u2014');

    const subtasksRule = buildStarterRuleInput('subtasks_done_complete', {
      projectId: PROJECT_ID,
      locale: 'vi',
    });
    expect(subtasksRule.actions).toHaveLength(2);
    expect(subtasksRule.actions[0]).toEqual({ type: 'set_status', status: 'done' });
    expect(subtasksRule.actions[1]).toEqual({ type: 'notify_member', target: 'project_owner' });

    const urgentBugRule = buildStarterRuleInput('urgent_bug_alert', {
      projectId: PROJECT_ID,
      locale: 'en',
      labels: LABELS,
    });
    expect(urgentBugRule.conditions).toHaveLength(2);
    expect(urgentBugRule.actions).toEqual([
      { type: 'notify_member', target: 'project_owner' },
      { type: 'add_label', labelId: LABEL_ID },
    ]);
  });

  it('round-trips multi-condition and multi-action draft rows and classifies Tier 1 vs Tier 2', () => {
    const conditions: ProjectAutomationCondition[] = [
      { field: 'issue_type', op: 'eq', value: 'bug' },
      { field: 'priority', op: 'in', value: ['high', 'urgent'] },
      { field: 'overdue_days', op: 'gte', value: 3 },
      { field: 'custom_field', op: 'eq', customFieldId: CUSTOM_FIELD_ID, value: 'VIP' },
      { field: 'assignee_user_id', op: 'is_empty' },
    ];

    const roundTrippedConditions = conditions
      .map((cond, idx) => draftRowToCondition(conditionToDraftRow(cond, `c-${String(idx)}`)))
      .filter((c): c is ProjectAutomationCondition => c !== null);

    expect(roundTrippedConditions).toEqual(conditions);
    for (const cond of roundTrippedConditions) {
      expect(zProjectAutomationCondition.safeParse(cond).success).toBe(true);
    }

    const actions: ProjectAutomationAction[] = [
      { type: 'set_status', status: 'done' },
      { type: 'notify_member', target: 'project_owner' },
      { type: 'add_label', labelId: LABEL_ID },
      { type: 'vy_triage_suggest' },
      { type: 'vy_draft_release_notes' },
    ];

    const roundTrippedActions = actions
      .map((act, idx) =>
        draftRowToAction(
          actionToDraftRow(act, `a-${String(idx)}`, {
            columnId: COLUMN_ID,
            labelId: LABEL_ID,
            userId: USER_ID,
            customFieldId: CUSTOM_FIELD_ID,
          }),
        ),
      )
      .filter((a): a is ProjectAutomationAction => a !== null);

    expect(roundTrippedActions).toEqual(actions);
    for (const act of roundTrippedActions) {
      expect(zProjectAutomationAction.safeParse(act).success).toBe(true);
    }

    expect(actionTier('set_status')).toBe(1);
    expect(actionTier('notify_member')).toBe(1);
    expect(actionTier('emit_webhook')).toBe(1);
    expect(actionTier('vy_triage_suggest')).toBe(2);
    expect(actionTier('vy_draft_release_notes')).toBe(2);
    expect(actionTier('vy_draft_portal_reply')).toBe(2);
  });

  it('renders ProjectAutomationStudio with template gallery, multi-condition/action controls, edit button, and Vy load-into-builder in vi and en', () => {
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
            initialVyDraft={VY_DRAFT}
            showSummaryHeader
          />,
        ),
      );

      expect(html).toContain('project-automation-studio');
      expect(html).toContain('automation-template-gallery');
      for (const tpl of PROJECT_AUTOMATION_STARTER_TEMPLATES) {
        expect(html).toContain(`automation-template-install-${tpl.id}`);
        expect(html).toContain(`automation-template-load-${tpl.id}`);
      }
      expect(html).toContain('automation-add-condition');
      expect(html).toContain('automation-condition-row-0');
      expect(html).toContain('automation-add-action');
      expect(html).toContain('automation-action-row-0');
      expect(html).toContain('automations-rule-action-select');
      expect(html).toContain(`automation-rule-edit-${RULE_ID}`);
      expect(html).toContain('automation-vy-load-builder');
    }
  });
});
