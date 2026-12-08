// SPDX-License-Identifier: AGPL-3.0-only
// SSR and unit rendering checks for Wave 15E Slice 1 (#7477, Refs #7475):
// Tier-2 @Vy proposal hydration CTAs, disabled Approve guard on needsVyGeneration placeholders,
// inline draft editor structured fields, status filter tabs, and source rule/task context.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type {
  ProjectAutomationProposalView,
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
  ProjectAutomationStudio,
  buildProposalDraftUpdatePayload,
  isProposalDraftEditable,
  proposalToDraftFormState,
} = await import('../src/components/project-automation-studio.tsx');

const PROJECT_ID = '00000000-0000-4000-8000-000000000701';
const TASK_ID = '00000000-0000-4000-8000-000000000702';
const RULE_ID = '00000000-0000-4000-8000-000000000703';
const PLACEHOLDER_PROP_ID = '00000000-0000-4000-8000-000000000704';
const READY_PROP_ID = '00000000-0000-4000-8000-000000000705';
const TRIAGE_PROP_ID = '00000000-0000-4000-8000-000000000706';

const COLUMNS: ProjectColumn[] = [];
const LABELS: ProjectLabel[] = [];
const CUSTOM_FIELDS: ProjectCustomField[] = [];
const MILESTONES: ProjectMilestone[] = [];

const PLACEHOLDER_PROPOSAL: ProjectAutomationProposalView = {
  id: PLACEHOLDER_PROP_ID,
  projectId: PROJECT_ID,
  ruleId: RULE_ID,
  runId: null,
  taskId: TASK_ID,
  actionType: 'draft_subtasks',
  title: 'Auto split subtasks',
  reason: 'Queued by rule',
  payload: {
    needsVyGeneration: true,
    triggerEvent: 'task.created',
    taskId: TASK_ID,
  },
  status: 'pending',
  tainted: true,
  decidedBy: null,
  decidedAt: null,
  decisionNote: null,
  expiresAt: null,
  createdBy: null,
  createdAt: '2027-06-01T00:00:00.000Z',
  updatedAt: '2027-06-01T00:00:00.000Z',
  ruleName: 'Split new tasks',
  taskKey: 'PRJ-42',
  taskTitle: 'Ship Wave 15E inbox',
};

const READY_SUBTASKS_PROPOSAL: ProjectAutomationProposalView = {
  ...PLACEHOLDER_PROPOSAL,
  id: READY_PROP_ID,
  payload: {
    taskId: TASK_ID,
    subtaskTitles: ['Check backend schema', 'Add UI draft editor'],
  },
};

const TRIAGE_PROPOSAL: ProjectAutomationProposalView = {
  ...PLACEHOLDER_PROPOSAL,
  id: TRIAGE_PROP_ID,
  actionType: 'triage_suggest',
  title: 'Triage suggestion',
  reason: 'High customer impact',
  payload: {
    taskId: TASK_ID,
    priority: 'high',
    issueType: 'bug',
  },
};

function seedCache(proposals: ProjectAutomationProposalView[]) {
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
    rules: [],
  });
  qc.setQueryData(['projects', 'automations', 'proposalsList', { projectId: PROJECT_ID, limit: 100 }], {
    projectId: PROJECT_ID,
    proposals,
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

describe('Projects Wave 15E Slice 1: Proposal Hydration & Inline Draft Editor UI (#7477)', () => {
  it('builds structured draft update payloads and rejects empty drafts', () => {
    expect(isProposalDraftEditable('draft_subtasks')).toBe(true);
    expect(isProposalDraftEditable('triage_suggest')).toBe(true);
    expect(isProposalDraftEditable('summarize_thread')).toBe(true);
    expect(isProposalDraftEditable('draft_release_notes')).toBe(true);
    expect(isProposalDraftEditable('draft_portal_reply')).toBe(true);
    expect(isProposalDraftEditable('bulk_edit')).toBe(false);

    const subtasksForm = proposalToDraftFormState(READY_SUBTASKS_PROPOSAL);
    expect(subtasksForm.subtasksText).toBe('Check backend schema\nAdd UI draft editor');
    expect(buildProposalDraftUpdatePayload(READY_SUBTASKS_PROPOSAL, { ...subtasksForm, subtasksText: '  \n  ' })).toBeNull();
    expect(buildProposalDraftUpdatePayload(READY_SUBTASKS_PROPOSAL, { ...subtasksForm, subtasksText: 'Step A\nStep B' })).toEqual({
      payload: { taskId: TASK_ID, subtaskTitles: ['Step A', 'Step B'] },
    });

    const triageForm = proposalToDraftFormState(TRIAGE_PROPOSAL);
    expect(triageForm.priority).toBe('high');
    expect(buildProposalDraftUpdatePayload(TRIAGE_PROPOSAL, { ...triageForm, priority: 'urgent', reason: 'Blocking pilot' })).toEqual({
      reason: 'Blocking pilot',
      payload: { taskId: TASK_ID, priority: 'urgent', issueType: 'bug' },
    });
  });

  it('disables Approve and renders Hydrate with @Vy + Manual Edit CTAs when needsVyGeneration is true, with status filter tabs and task link', () => {
    seedCache([PLACEHOLDER_PROPOSAL, READY_SUBTASKS_PROPOSAL]);

    for (const locale of ['vi', 'en'] as const) {
      const html = renderToStaticMarkup(
        wrap(
          locale,
          <ProjectAutomationStudio
            orgSlug="acme-vn"
            projectId={PROJECT_ID}
            canManage
            canWrite
            columns={COLUMNS}
            labels={LABELS}
            members={[]}
            cycles={[]}
            customFields={CUSTOM_FIELDS}
            milestones={MILESTONES}
            initialTab="proposals"
          />,
        ),
      );

      // Status filter tabs
      expect(html).toContain('automation-proposals-filter-tabs');
      expect(html).toContain('automation-proposals-filter-pending');
      expect(html).toContain('automation-proposals-filter-approved');
      expect(html).toContain('automation-proposals-filter-rejected');
      expect(html).toContain('automation-proposals-filter-all');

      // Source context: rule badge and clickable task link
      expect(html).toContain(`automation-proposal-rule-${PLACEHOLDER_PROP_ID}`);
      expect(html).toContain('Split new tasks');
      expect(html).toContain(`/o/acme-vn/projects/${PROJECT_ID}?task=${TASK_ID}`);
      expect(html).toContain('[PRJ-42] Ship Wave 15E inbox');

      // Placeholder proposal: Hydrate + Manual Edit CTAs + disabled Approve button
      expect(html).toContain('data-testid="automation-proposal-hydrate-vy"');
      expect(html).toContain('data-testid="automation-proposal-manual-edit"');
      expect(html).toContain(`automation-proposal-needs-vy-hint-${PLACEHOLDER_PROP_ID}`);
      expect(html).toMatch(
        new RegExp(`<button[^>]*disabled=""[^>]*data-testid="automation-proposal-approve-${PLACEHOLDER_PROP_ID}"`),
      );

      // Ready proposal: Edit draft button rendered and Approve button NOT disabled
      expect(html).toContain(`data-testid="automation-proposal-edit-draft-${READY_PROP_ID}"`);
      expect(html).not.toMatch(
        new RegExp(`<button[^>]*disabled=""[^>]*data-testid="automation-proposal-approve-${READY_PROP_ID}"`),
      );
    }
  });

  it('renders inline draft editor fields for draft_subtasks and triage_suggest', () => {
    seedCache([READY_SUBTASKS_PROPOSAL, TRIAGE_PROPOSAL]);

    const subtasksEditorHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectAutomationStudio
          orgSlug="acme-vn"
          projectId={PROJECT_ID}
          canManage
          canWrite
          columns={COLUMNS}
          labels={LABELS}
          members={[]}
          cycles={[]}
          customFields={CUSTOM_FIELDS}
          milestones={MILESTONES}
          initialTab="proposals"
          initialEditingProposalId={READY_PROP_ID}
        />,
      ),
    );
    expect(subtasksEditorHtml).toContain(`automation-proposal-draft-editor-${READY_PROP_ID}`);
    expect(subtasksEditorHtml).toContain('data-testid="automation-proposal-draft-subtasks"');
    expect(subtasksEditorHtml).toContain('data-testid="automation-proposal-save-draft"');

    const triageEditorHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectAutomationStudio
          orgSlug="acme-vn"
          projectId={PROJECT_ID}
          canManage
          canWrite
          columns={COLUMNS}
          labels={LABELS}
          members={[]}
          cycles={[]}
          customFields={CUSTOM_FIELDS}
          milestones={MILESTONES}
          initialTab="proposals"
          initialEditingProposalId={TRIAGE_PROP_ID}
        />,
      ),
    );
    expect(triageEditorHtml).toContain(`automation-proposal-draft-editor-${TRIAGE_PROP_ID}`);
    expect(triageEditorHtml).toContain('data-testid="automation-proposal-draft-priority"');
    expect(triageEditorHtml).toContain('data-testid="automation-proposal-draft-reason"');
  });
});
