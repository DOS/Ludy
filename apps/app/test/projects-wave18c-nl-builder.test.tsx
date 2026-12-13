// SPDX-License-Identifier: AGPL-3.0-only
// SSR and unit checks for Wave 18C Slice 3 NL Rule Builder UI (#8596, Refs #8593):
// ProjectAutomationNlBar (works with AI off, 4 Vietnamese/English SME example chips,
// deterministic vs @Vy mode hint banners) and ProjectAutomationStudio integration.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type {
  ProjectAutomationRuleDraft,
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
  PROJECT_AUTOMATION_NL_PROMPT_CHIPS,
  ProjectAutomationNlBar,
} = await import('../src/components/project-automation-nl-bar.tsx');
const { ProjectAutomationStudio } = await import('../src/components/project-automation-studio.tsx');

const PROJECT_ID = '00000000-0000-4000-8000-000000000301';

const COLUMNS: ProjectColumn[] = [
  {
    id: '50000000-0000-4000-8000-000000000001',
    projectId: PROJECT_ID,
    name: 'Chờ duyệt',
    taskStatus: 'in_review',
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
    name: 'Gấp',
    colorToken: 'destructive',
    description: null,
    createdAt: '2027-05-01T00:00:00.000Z',
  },
];
const MEMBERS = [
  { userId: '70000000-0000-4000-8000-000000000001', displayName: 'Nguyễn Văn An', email: 'an@example.com', hasPosition: true },
];
const CYCLES = [{ id: '80000000-0000-4000-8000-000000000001', name: 'Chu kỳ 1', status: 'active' }];
const CUSTOM_FIELDS: ProjectCustomField[] = [];
const MILESTONES: ProjectMilestone[] = [];

const SAMPLE_DRAFT: ProjectAutomationRuleDraft = {
  name: 'Khi quá hạn 2 ngày: đặt ưu tiên khẩn cấp và báo chủ dự án',
  description: 'Quy tắc soạn theo bộ quy tắc xác định sẵn.',
  triggerEvent: 'task.overdue',
  conditions: [{ field: 'overdue_days', op: 'gte', value: 2 }],
  actions: [
    { type: 'set_priority', priority: 'urgent' },
    { type: 'notify_member', target: 'project_owner' },
  ],
  reason: 'Bản nháp tạo theo bộ quy tắc xác định sẵn khi không dùng AI.',
  tainted: true,
};

function seedCacheAiOff() {
  const qc = queryClientState.current;
  qc.clear();
  qc.setQueryData(['ai', 'meter', { module: 'projects' }], {
    scope: null,
    aiOn: false,
    state: 'none',
    percent: null,
  });
  qc.setQueryData(['projects', 'automations', 'rulesList', { projectId: PROJECT_ID }], {
    projectId: PROJECT_ID,
    enabledCount: 0,
    maxRules: 25,
    rules: [],
  });
  qc.setQueryData(['projects', 'automations', 'recommendations', { projectId: PROJECT_ID }], {
    projectId: PROJECT_ID,
    recommendations: [],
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

describe('Projects Wave 18C Slice 3 NL Rule Builder UI (#8596)', () => {
  it('exposes 4 localized SME example prompt chips and stays usable when AI is off', () => {
    expect(PROJECT_AUTOMATION_NL_PROMPT_CHIPS).toHaveLength(4);
    for (const chip of PROJECT_AUTOMATION_NL_PROMPT_CHIPS) {
      expect(chip.label.vi.length).toBeGreaterThan(5);
      expect(chip.label.en.length).toBeGreaterThan(5);
      expect(chip.prompt.vi.length).toBeGreaterThan(10);
      expect(chip.prompt.en.length).toBeGreaterThan(10);
    }

    seedCacheAiOff();
    const htmlVi = renderToStaticMarkup(
      wrap(
        'vi',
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
          showSummaryHeader
        />,
      ),
    );

    expect(htmlVi).toContain('project-automation-nl-bar');
    expect(htmlVi).toContain('automations-nl-offline-badge');
    expect(htmlVi).toContain('automations-vy-draft-btn');
    // Must NOT be hard-blocked by AiActionButton when AI is off
    expect(htmlVi).not.toContain('data-ai-blocked="off"');
    for (const chip of PROJECT_AUTOMATION_NL_PROMPT_CHIPS) {
      expect(htmlVi).toContain(`automations-nl-chip-${chip.id}`);
    }
  });

  it('renders distinct deterministic vs @Vy mode hint banners in vi and en', () => {
    seedCacheAiOff();

    const deterministicVi = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectAutomationNlBar
          formId="nl-test"
          locale="vi"
          prompt="Khi công việc quá hạn 2 ngày thì nâng ưu tiên khẩn cấp và báo chủ dự án"
          onPromptChange={() => undefined}
          onSubmitPrompt={() => undefined}
          isDrafting={false}
          isSaving={false}
          draft={SAMPLE_DRAFT}
          draftSource="deterministic"
          notice={null}
          onSaveDraft={() => undefined}
          onLoadIntoBuilder={() => undefined}
          onDiscardDraft={() => undefined}
          triggerLabel={() => 'Quá hạn'}
        />,
      ),
    );
    expect(deterministicVi).toContain('automations-nl-mode-hint');
    expect(deterministicVi).toContain('automations-nl-mode-badge');
    expect(deterministicVi).toContain('Bản nháp tạo theo quy tắc khi tắt AI');
    expect(deterministicVi).toContain('automations-vy-save-draft-btn');

    const aiEn = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectAutomationNlBar
          formId="nl-test-en"
          locale="en"
          prompt="When a task is overdue 2 days, set priority urgent and notify project owner"
          onPromptChange={() => undefined}
          onSubmitPrompt={() => undefined}
          isDrafting={false}
          isSaving={false}
          draft={SAMPLE_DRAFT}
          draftSource="ai"
          notice={null}
          onSaveDraft={() => undefined}
          onLoadIntoBuilder={() => undefined}
          onDiscardDraft={() => undefined}
          triggerLabel={() => 'Task overdue'}
        />,
      ),
    );
    expect(aiEn).toContain('automations-nl-mode-hint');
    expect(aiEn).toContain('Draft from @Vy');
    expect(aiEn).not.toContain('automations-nl-mode-badge');
  });
});
