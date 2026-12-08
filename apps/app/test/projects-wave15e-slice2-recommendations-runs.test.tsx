// SPDX-License-Identifier: AGPL-3.0-only
// SSR rendering checks for Wave 15E Slice 2 (#7478, Refs #7475):
// Tailored recommendation cards, rule health badges, plain-language rule summary,
// rule search & clone controls, and filterable run inspector with retry button guards.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type {
  ProjectAutomationRecommendation,
  ProjectAutomationRuleView,
  ProjectAutomationRunView,
  ProjectColumn,
  ProjectCustomField,
  ProjectLabel,
  ProjectMilestone,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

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
    dateTime: (v: string) => v.slice(0, 16),
    time: (v: string) => v.slice(11, 16),
    weekdayShort: () => 'Mon',
    number: (v: number | bigint | string) => String(v),
    money: (v: string) => `${v} VND`,
    aiAmount: (v: string) => v,
  }),
  useLocaleSetting: () => ({ locale: 'vi', setLocale: () => undefined }),
}));

const { ProjectAutomationStudio } = await import('../src/components/project-automation-studio.tsx');

const PROJECT_ID = '00000000-0000-4000-8000-000000000801';
const RULE_ID = '00000000-0000-4000-8000-000000000802';
const TASK_ID = '00000000-0000-4000-8000-000000000803';
const FAILED_RUN_ID = '00000000-0000-4000-8000-000000000804';
const MEETING_RUN_ID = '00000000-0000-4000-8000-000000000805';

const COLUMNS: ProjectColumn[] = [];
const LABELS: ProjectLabel[] = [];
const CUSTOM_FIELDS: ProjectCustomField[] = [];
const MILESTONES: ProjectMilestone[] = [];

const SAMPLE_RULE: ProjectAutomationRuleView = {
  id: RULE_ID,
  projectId: PROJECT_ID,
  name: 'Cảnh báo lỗi khẩn',
  description: 'Thông báo ngay cho chủ dự án',
  triggerEvent: 'task.created',
  conditions: [{ field: 'priority', op: 'eq', value: 'urgent' }],
  actions: [{ type: 'notify_member', target: 'project_owner' }],
  enabled: true,
  aiDrafted: false,
  position: 0,
  createdBy: null,
  createdAt: '2027-06-01T00:00:00.000Z',
  updatedAt: '2027-06-01T00:00:00.000Z',
  lastRunAt: '2027-06-02T09:30:00.000Z',
  lastRunStatus: 'failed',
  recentFailedCount: 2,
};

const SAMPLE_RECS: ProjectAutomationRecommendation[] = [
  {
    templateKey: 'overdue_escalate',
    triggerEvent: 'task.overdue',
    tier: 1,
    signalCount: 4,
  },
];

const SAMPLE_RUNS: ProjectAutomationRunView[] = [
  {
    id: FAILED_RUN_ID,
    projectId: PROJECT_ID,
    ruleId: RULE_ID,
    taskId: TASK_ID,
    triggerEventId: '00000000-0000-4000-8000-000000000890',
    triggerEvent: 'task.created',
    depth: 0,
    status: 'failed',
    detail: { reason: 'CYCLE_NOT_FOUND' },
    errorCode: 'CYCLE_NOT_FOUND',
    createdAt: '2027-06-02T09:30:00.000Z',
    updatedAt: '2027-06-02T09:30:00.000Z',
    ruleName: 'Cảnh báo lỗi khẩn',
    taskKey: 'LUD-99',
    taskTitle: 'Sửa lỗi thanh toán',
  },
  {
    id: MEETING_RUN_ID,
    projectId: PROJECT_ID,
    ruleId: RULE_ID,
    taskId: null,
    triggerEventId: '00000000-0000-4000-8000-000000000891',
    triggerEvent: 'meeting.minutes_published',
    depth: 0,
    status: 'failed',
    detail: { reason: 'MEETING_ERR' },
    errorCode: 'MEETING_ERR',
    createdAt: '2027-06-02T09:35:00.000Z',
    updatedAt: '2027-06-02T09:35:00.000Z',
    ruleName: 'Tạo việc từ cuộc họp',
    taskKey: null,
    taskTitle: null,
  },
];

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
    rules: [SAMPLE_RULE],
  });
  qc.setQueryData(['projects', 'automations', 'recommendations', { projectId: PROJECT_ID }], {
    projectId: PROJECT_ID,
    recommendations: SAMPLE_RECS,
  });
  qc.setQueryData(['projects', 'automations', 'proposalsList', { projectId: PROJECT_ID, limit: 100 }], {
    projectId: PROJECT_ID,
    proposals: [],
  });
  qc.setQueryData(['projects', 'automations', 'runsList', { projectId: PROJECT_ID, limit: 100 }], {
    projectId: PROJECT_ID,
    runs: SAMPLE_RUNS,
  });
}

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={queryClientState.current}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

describe('Projects Wave 15E Slice 2: Recommendations, Rule Health & Run Inspector UI (#7478)', () => {
  it('renders recommendation banner, rule health badges, plain-language summary, search, and clone button', () => {
    seedCache();
    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectAutomationStudio
          orgSlug="demo-org"
          projectId={PROJECT_ID}
          canManage
          canWrite
          columns={COLUMNS}
          labels={LABELS}
          members={[]}
          cycles={[]}
          customFields={CUSTOM_FIELDS}
          milestones={MILESTONES}
          initialTab="rules"
        />,
      ),
    );

    expect(html).toContain('data-testid="automation-recommendations-banner"');
    expect(html).toContain('data-testid="automation-recommendation-card-overdue_escalate"');
    expect(html).toContain('4 công việc đang quá hạn');
    expect(html).toContain('data-testid="automations-rule-search-input"');
    expect(html).toContain(`data-testid="automation-rule-summary-${RULE_ID}"`);
    expect(html).toContain(`data-testid="automation-rule-health-${RULE_ID}"`);
    expect(html).toContain(`data-testid="automation-rule-failed-count-${RULE_ID}"`);
    expect(html).toContain(`data-testid="automation-rule-clone-${RULE_ID}"`);
  });

  it('renders run filters, rule name, clickable task link, and Retry only for non-meeting failed runs', () => {
    seedCache();
    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectAutomationStudio
          orgSlug="demo-org"
          projectId={PROJECT_ID}
          canManage
          canWrite
          columns={COLUMNS}
          labels={LABELS}
          members={[]}
          cycles={[]}
          customFields={CUSTOM_FIELDS}
          milestones={MILESTONES}
          initialTab="runs"
        />,
      ),
    );

    expect(html).toContain('data-testid="automations-runs-rule-filter"');
    expect(html).toContain('data-testid="automations-runs-status-filter"');
    expect(html).toContain(`data-testid="automation-run-rule-${FAILED_RUN_ID}"`);
    expect(html).toContain('[LUD-99] Sửa lỗi thanh toán');
    expect(html).toContain(`data-testid="automation-run-retry-${FAILED_RUN_ID}"`);
    expect(html).not.toContain(`data-testid="automation-run-retry-${MEETING_RUN_ID}"`);
  });
});
