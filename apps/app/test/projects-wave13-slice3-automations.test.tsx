// SPDX-License-Identifier: AGPL-3.0-only
// SSR and unit rendering checks for Wave 13 Slice 3 (#6621, Refs #6617, ADR-0066 D-3):
// ProjectAutomationsDialog (Vy NL Drafter, Tier 1 Rules, Human Approval Queue, Run Audit Log),
// ProjectTaskVyAssistPanel (Tier 2 @Vy assist), and pure helper guards.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type {
  ProjectAutomationProposalView,
  ProjectAutomationRuleDraft,
  ProjectAutomationRuleView,
  ProjectAutomationRunView,
  ProjectColumn,
  ProjectCustomField,
  ProjectLabel,
  ProjectMilestone,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

const queryClientState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));

vi.mock('@ludy/ui/components/dialog', async () => ({
  Dialog: ({ children, open }: { children?: ReactNode | undefined; open?: boolean | undefined }) =>
    open === false ? null : createElement('div', null, children),
  DialogClose: ({ children }: { children?: ReactNode }) => createElement('button', null, children),
  DialogContent: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
    createElement('div', typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : null, children),
  DialogDescription: ({ children }: { children?: ReactNode }) => createElement('p', null, children),
  DialogFooter: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DialogHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DialogTitle: ({ children }: { children?: ReactNode }) => createElement('h2', null, children),
  DialogTrigger: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
}));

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

const {
  ProjectAutomationsDialog,
  canSubmitDraftedAutomationRule,
  formatProposalPayloadPreview,
  ruleEnabledLimitReached,
} = await import('../src/components/project-automations-dialog.tsx');
type AutomationsTab = import('../src/components/project-automations-dialog.tsx').AutomationsTab;
type ProjectAutomationMemberOption = import('../src/components/project-automations-dialog.tsx').ProjectAutomationMemberOption;
type ProjectAutomationCycleOption = import('../src/components/project-automations-dialog.tsx').ProjectAutomationCycleOption;
const { ProjectTaskVyAssistPanel } = await import('../src/components/project-task-vy-assist-panel.tsx');

const PROJECT_ID = '00000000-0000-4000-8000-000000000101';
const TASK_ID = '00000000-0000-4000-8000-000000000102';
const RULE_ID = '00000000-0000-4000-8000-000000000103';
const PROP_ID = '00000000-0000-4000-8000-000000000104';
const RUN_ID = '00000000-0000-4000-8000-000000000105';

const COLUMNS: ProjectColumn[] = [
  {
    id: '50000000-0000-4000-8000-000000000001',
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
    id: '60000000-0000-4000-8000-000000000001',
    projectId: PROJECT_ID,
    name: 'urgent',
    colorToken: 'destructive',
    description: null,
    createdAt: '2027-05-01T00:00:00.000Z',
  },
];
const MEMBERS: ProjectAutomationMemberOption[] = [
  { userId: '70000000-0000-4000-8000-000000000001', displayName: 'Minh Nguyen', email: 'minh@example.com' },
];
const CYCLES: ProjectAutomationCycleOption[] = [
  { id: '80000000-0000-4000-8000-000000000001', name: 'Sprint 1', status: 'active' },
];
const CUSTOM_FIELDS: ProjectCustomField[] = [
  {
    id: '90000000-0000-4000-8000-000000000001',
    projectId: PROJECT_ID,
    key: 'cost',
    name: 'Budget',
    fieldType: 'money',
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
    id: '91000000-0000-4000-8000-000000000001',
    projectId: PROJECT_ID,
    name: 'Launch',
    description: null,
    targetOn: '2027-07-01',
    status: 'open',
    sortKey: '0001',
    createdAt: '2027-05-01T00:00:00.000Z',
    updatedAt: '2027-05-01T00:00:00.000Z',
    taskCount: 2,
    doneTaskCount: 1,
    goals: [],
  },
];

const RULE: ProjectAutomationRuleView = {
  id: RULE_ID,
  projectId: PROJECT_ID,
  name: 'Escalate urgent tasks',
  description: 'Moves urgent tasks to In Progress',
  triggerEvent: 'task.created',
  conditions: [{ field: 'priority', op: 'eq', value: 'high' }],
  actions: [{ type: 'set_priority', priority: 'urgent' }],
  enabled: true,
  aiDrafted: true,
  position: 0,
  createdBy: MEMBERS[0]!.userId,
  createdAt: '2027-05-02T00:00:00.000Z',
  updatedAt: '2027-05-02T00:00:00.000Z',
};

const PROPOSAL: ProjectAutomationProposalView = {
  id: PROP_ID,
  projectId: PROJECT_ID,
  ruleId: RULE_ID,
  runId: RUN_ID,
  taskId: TASK_ID,
  actionType: 'draft_subtasks',
  title: 'Suggested launch checklist',
  reason: 'Split task into verifiable steps',
  payload: { subtaskTitles: ['Run smoke test', 'Notify customer'], priority: 'high' },
  status: 'pending',
  tainted: true,
  decidedBy: null,
  decidedAt: null,
  decisionNote: null,
  expiresAt: null,
  createdBy: MEMBERS[0]!.userId,
  createdAt: '2027-05-02T00:00:00.000Z',
  updatedAt: '2027-05-02T00:00:00.000Z',
};

const RUN: ProjectAutomationRunView = {
  id: RUN_ID,
  projectId: PROJECT_ID,
  ruleId: RULE_ID,
  taskId: TASK_ID,
  triggerEventId: '92000000-0000-4000-8000-000000000001',
  triggerEvent: 'task.created',
  depth: 0,
  status: 'deferred_locked',
  detail: { reason: 'task_checked_out' },
  errorCode: 'TASK_CHECKED_OUT',
  createdAt: '2027-05-02T00:00:00.000Z',
  updatedAt: '2027-05-02T00:00:00.000Z',
};

function seedCache(aiOn = true) {
  const qc = queryClientState.current;
  qc.clear();
  qc.setQueryData(['ai', 'meter', { module: 'projects' }], {
    scope: null,
    aiOn,
    state: aiOn ? 'ok' : 'none',
    percent: aiOn ? 15 : null,
  });
  qc.setQueryData(['projects', 'automations', 'rulesList', { projectId: PROJECT_ID }], {
    projectId: PROJECT_ID,
    enabledCount: 1,
    maxRules: 25,
    rules: [RULE],
  });
  qc.setQueryData(['projects', 'automations', 'proposalsList', { projectId: PROJECT_ID, limit: 100 }], {
    projectId: PROJECT_ID,
    proposals: [PROPOSAL],
  });
  qc.setQueryData(['projects', 'automations', 'runsList', { projectId: PROJECT_ID, limit: 100 }], {
    projectId: PROJECT_ID,
    runs: [RUN],
  });
}

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={queryClientState.current}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

describe('Projects Wave 13 Slice 3 Automations & @Vy UI (#6621)', () => {
  it('validates rule cap, tainted Vy rule draft guard, and proposal payload preview formatting', () => {
    const enabledList = Array.from({ length: 24 }, (_, idx) => ({ ...RULE, id: `r-${String(idx)}`, enabled: true }));
    expect(ruleEnabledLimitReached(enabledList)).toBe(false);
    expect(ruleEnabledLimitReached([...enabledList, { ...RULE, id: 'r-25', enabled: false }])).toBe(false);
    expect(ruleEnabledLimitReached([...enabledList, { ...RULE, id: 'r-25', enabled: true }])).toBe(true);

    const validDraft: ProjectAutomationRuleDraft = {
      name: 'Escalate urgent',
      description: null,
      triggerEvent: 'task.created',
      conditions: [],
      actions: [{ type: 'set_priority', priority: 'urgent' }],
      reason: 'Fast escalation',
      tainted: true,
    };
    expect(canSubmitDraftedAutomationRule(null)).toBe(false);
    expect(canSubmitDraftedAutomationRule({ ...validDraft, name: '   ' })).toBe(false);
    expect(canSubmitDraftedAutomationRule({ ...validDraft, actions: [] })).toBe(false);
    expect(canSubmitDraftedAutomationRule(validDraft)).toBe(true);

    const preview = formatProposalPayloadPreview(PROPOSAL);
    expect(preview).toEqual(['Run smoke test', 'Notify customer', 'Priority: high']);
  });

  it('renders ProjectAutomationsDialog tabs (rules, proposals, runs) in vi and en with pending & lock indicators', () => {
    const renderTab = (locale: 'vi' | 'en', tab: AutomationsTab) => {
      seedCache(true);
      return renderToStaticMarkup(
        wrap(
          locale,
          <ProjectAutomationsDialog
            open
            onOpenChange={() => undefined}
            projectId={PROJECT_ID}
            canManage
            canWrite
            columns={COLUMNS}
            labels={LABELS}
            members={MEMBERS}
            cycles={CYCLES}
            customFields={CUSTOM_FIELDS}
            milestones={MILESTONES}
            initialTab={tab}
          />,
        ),
      );
    };

    const rulesVi = renderTab('vi', 'rules');
    expect(rulesVi).toContain('project-automations-dialog');
    expect(rulesVi).toContain('automations-vy-draft-btn');
    expect(rulesVi).toContain('automations-rule-create-btn');
    expect(rulesVi).toContain('Escalate urgent tasks');
    expect(rulesVi).toContain('automations-pending-badge');
    expect(rulesVi).toContain('1/25');

    const proposalsEn = renderTab('en', 'proposals');
    expect(proposalsEn).toContain('Suggested launch checklist');
    expect(proposalsEn).toContain('Run smoke test');
    expect(proposalsEn).toContain(`automation-proposal-approve-${PROP_ID}`);
    expect(proposalsEn).toContain(`automation-proposal-reject-${PROP_ID}`);

    const runsVi = renderTab('vi', 'runs');
    expect(runsVi).toContain(`automation-run-item-${RUN_ID}`);
    expect(runsVi).toContain('TASK_CHECKED_OUT');
  });

  it('renders ProjectTaskVyAssistPanel cleanly in vi and en', () => {
    seedCache(true);
    const viHtml = renderToStaticMarkup(
      wrap('vi', <ProjectTaskVyAssistPanel projectId={PROJECT_ID} taskId={TASK_ID} />),
    );
    expect(viHtml).toContain('task-vy-assist-panel');
    expect(viHtml).toContain('task-vy-assist-select');
    expect(viHtml).toContain('task-vy-assist-ask-btn');

    seedCache(false);
    const enOffHtml = renderToStaticMarkup(
      wrap('en', <ProjectTaskVyAssistPanel projectId={PROJECT_ID} taskId={TASK_ID} />),
    );
    expect(enOffHtml).toContain('task-vy-assist-panel');
  });
});
