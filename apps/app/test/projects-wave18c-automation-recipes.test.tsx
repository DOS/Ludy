// SPDX-License-Identifier: AGPL-3.0-only
// Wave 18C Slice 2 (Refs #8595, Refs #8593): Mounted DOM tests for ProjectAutomationStudio UX v2:
// - ARIA role="tablist" category filter with roving tabIndex and ArrowRight/ArrowLeft/Home/End keyboard nav
// - 16 categorized SME recipes with KHI/NEU/THI summary chips and 1-click "Dùng công thức này" install
// - Loading a recipe into the visual Rule Builder and live KHI/NEU/THI preview updates on trigger/condition/action edits
// - Plain-language KHI/NEU/THI sentence on saved rule cards with resolved column/label/member/customField names
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ProjectAutomationRuleView,
  ProjectColumn,
  ProjectCustomField,
  ProjectLabel,
  ProjectMilestone,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const apiState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  ruleCreateMock: vi.fn<(input: unknown) => Promise<unknown>>(() => Promise.resolve({})),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  apiState.queryClient = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => ({
            queryKey: args && 'input' in args ? [...path, args.input] : path,
            queryFn: () => Promise.resolve({}),
          });
        }
        if (prop === 'mutationOptions') {
          return (opts?: Record<string, unknown>) => ({
            mutationFn: (input: unknown) => {
              if (path.join('.') === 'projects.automations.ruleCreate') {
                return apiState.ruleCreateMock(input);
              }
              return Promise.resolve({});
            },
            ...opts,
          });
        }
        if (prop === 'call') return () => Promise.resolve({});
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    clientForOrg: () => node([]),
    orpc: node([]),
    queryClient: apiState.queryClient,
    errorMessage: String,
  };
});

vi.mock('../src/lib/toast.ts', () => ({ toast: vi.fn() }));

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

vi.mock('../src/components/ai-action-button.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    AiActionButton: ({
      children,
      aiModule: _aiModule,
      ...rest
    }: { children?: ReactNode; aiModule?: string } & Record<string, unknown>) =>
      h('button', { type: 'button', ...rest }, children),
  };
});

// Install scoped DOM before loading react-dom/client so React 19 registers input/change handlers cleanly.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ProjectAutomationStudio } = await import('../src/components/project-automation-studio.tsx');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

const PROJECT_ID = '00000000-0000-4000-8000-000000008595';
const COLUMN_ID = '10000000-0000-4000-8000-000000000001';
const LABEL_ID = '20000000-0000-4000-8000-000000000001';
const USER_ID = '30000000-0000-4000-8000-000000000001';
const CUSTOM_FIELD_ID = '40000000-0000-4000-8000-000000000001';
const RULE_ID = '50000000-0000-4000-8000-000000000001';

const COLUMNS: readonly ProjectColumn[] = [
  {
    id: COLUMN_ID,
    projectId: PROJECT_ID,
    name: 'Chờ nghiệm thu',
    taskStatus: 'in_review',
    color: 'primary',
    wipLimit: null,
    sortKey: 'a1',
    createdAt: '2027-06-01T00:00:00.000Z',
    updatedAt: '2027-06-01T00:00:00.000Z',
  },
];

const LABELS: readonly ProjectLabel[] = [
  {
    id: LABEL_ID,
    projectId: PROJECT_ID,
    name: 'Gấp',
    colorToken: 'destructive',
    description: null,
    createdAt: '2027-06-01T00:00:00.000Z',
  },
];

const MEMBERS = [{ userId: USER_ID, displayName: 'Minh Phạm', email: 'minh@example.com', hasPosition: true }];
const CYCLES = [{ id: '60000000-0000-4000-8000-000000000001', name: 'Tuần 24', status: 'active' }];
const CUSTOM_FIELDS: readonly ProjectCustomField[] = [
  {
    id: CUSTOM_FIELD_ID,
    projectId: PROJECT_ID,
    key: 'contract_code',
    name: 'Mã hợp đồng',
    fieldType: 'text',
    options: null,
    showOnCard: false,
    showInPortal: false,
    position: 0,
    archivedAt: null,
    createdAt: '2027-06-01T00:00:00.000Z',
    updatedAt: '2027-06-01T00:00:00.000Z',
  },
];
const MILESTONES: readonly ProjectMilestone[] = [
  {
    id: '70000000-0000-4000-8000-000000000001',
    projectId: PROJECT_ID,
    name: 'Nghiệm thu Đợt 1',
    description: null,
    targetOn: '2027-07-15',
    status: 'open',
    sortKey: '0001',
    createdAt: '2027-06-01T00:00:00.000Z',
    updatedAt: '2027-06-01T00:00:00.000Z',
    taskCount: 3,
    doneTaskCount: 1,
    goals: [],
  },
];

const SAVED_RULE: ProjectAutomationRuleView = {
  id: RULE_ID,
  projectId: PROJECT_ID,
  name: 'Cảnh báo trễ hạn 2 ngày',
  description: 'Nâng ưu tiên và báo chủ dự án',
  triggerEvent: 'task.overdue',
  conditions: [
    { field: 'overdue_days', op: 'gte', value: 2 },
    { field: 'column_id', op: 'eq', value: COLUMN_ID },
  ],
  actions: [
    { type: 'add_label', labelId: LABEL_ID },
    { type: 'assign_member', userId: USER_ID },
  ],
  enabled: true,
  aiDrafted: false,
  position: 0,
  createdBy: USER_ID,
  createdAt: '2027-06-02T00:00:00.000Z',
  updatedAt: '2027-06-02T00:00:00.000Z',
};

function seedCache(): void {
  const qc = apiState.queryClient;
  qc.clear();
  qc.setQueryData(['projects', 'automations', 'rulesList', { projectId: PROJECT_ID }], {
    projectId: PROJECT_ID,
    enabledCount: 1,
    maxRules: 25,
    rules: [SAVED_RULE],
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

function byTestId(container: FakeDomNode, testId: string): FakeDomNode | null {
  return container.querySelector(`[data-testid="${testId}"]`);
}

function allByTestIdPrefix(container: FakeDomNode, prefix: string): FakeDomNode[] {
  return container
    .querySelectorAll('[data-testid]')
    .filter((node) => node.getAttribute('data-testid')?.startsWith(prefix) ?? false);
}

async function typeInto(node: FakeDomNode | null, value: string): Promise<void> {
  expect(node).not.toBeNull();
  await act(async () => {
    if (!node) return;
    if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
    valueSetter.call(node, value);
    node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
  });
}

async function clickNode(node: FakeDomNode | null): Promise<void> {
  expect(node).not.toBeNull();
  await act(async () => {
    node?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
  });
}

async function pressKey(node: FakeDomNode | null, key: string): Promise<void> {
  expect(node).not.toBeNull();
  await act(async () => {
    node?.dispatchEvent({ type: 'keydown', key, bubbles: true, cancelable: true });
  });
}

async function selectOption(node: FakeDomNode | null, value: string): Promise<void> {
  expect(node).not.toBeNull();
  await act(async () => {
    if (!node) return;
    // Update option.selected (keeping FakeDomNode._value empty) so React's controlled <select> updates cleanly.
    for (const opt of node.options) {
      opt.selected = opt.value === value;
    }
    node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
  });
}

describe('Wave 18C Slice 2 Automation Studio UX v2 DOM interactions (#8595)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    apiState.ruleCreateMock.mockClear();
    await domHarness.teardownScopedDom();
  });

  async function mountStudio(locale: 'vi' | 'en' = 'vi') {
    const body = domHarness.installScopedDom();
    seedCache();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={apiState.queryClient}>
          <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
            <ProjectAutomationStudio
              orgSlug="hoa-sen"
              projectId={PROJECT_ID}
              canManage
              canWrite
              columns={COLUMNS}
              labels={LABELS}
              members={MEMBERS}
              cycles={CYCLES}
              customFields={CUSTOM_FIELDS}
              milestones={MILESTONES}
              enabled={false}
              showSummaryHeader
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    return container;
  }

  it('supports ARIA category tablist keyboard navigation (ArrowRight, ArrowLeft, Home, End) with roving tabIndex', async () => {
    const container = await mountStudio('vi');

    const tablist = byTestId(container, 'automation-recipe-category-tablist');
    expect(tablist?.getAttribute('role')).toBe('tablist');

    const allTab = byTestId(container, 'automation-recipe-category-tab-all');
    const slaTab = byTestId(container, 'automation-recipe-category-tab-sla_alerts');
    const intakeTab = byTestId(container, 'automation-recipe-category-tab-client_intake');
    const gitTab = byTestId(container, 'automation-recipe-category-tab-software_git');

    expect(allTab?.getAttribute('aria-selected')).toBe('true');
    expect(allTab?.getAttribute('tabindex')).toBe('0');
    expect(slaTab?.getAttribute('aria-selected')).toBe('false');
    expect(slaTab?.getAttribute('tabindex')).toBe('-1');
    expect(allByTestIdPrefix(container, 'automation-template-card-')).toHaveLength(17);

    // ArrowRight moves from 'all' -> 'sla_alerts' and moves focus + roving tabIndex
    await pressKey(allTab, 'ArrowRight');
    expect(slaTab?.getAttribute('aria-selected')).toBe('true');
    expect(slaTab?.getAttribute('tabindex')).toBe('0');
    expect(allTab?.getAttribute('tabindex')).toBe('-1');
    expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBe(slaTab);
    expect(allByTestIdPrefix(container, 'automation-template-card-')).toHaveLength(6);
    expect(byTestId(container, 'automation-template-card-budget_threshold_alert')).not.toBeNull();
    expect(byTestId(container, 'automation-template-card-overdue_2d_escalate')).not.toBeNull();
    expect(byTestId(container, 'automation-template-card-due_soon_2d_high_priority_remind')).not.toBeNull();
    expect(byTestId(container, 'automation-template-card-urgent_unassigned_alert')).not.toBeNull();
    expect(byTestId(container, 'automation-template-card-pr_merged_done')).toBeNull();

    // ArrowRight moves to 'client_intake'
    await pressKey(slaTab, 'ArrowRight');
    expect(intakeTab?.getAttribute('aria-selected')).toBe('true');
    expect(allByTestIdPrefix(container, 'automation-template-card-')).toHaveLength(2);
    expect(byTestId(container, 'automation-template-card-triage_sla_alert')).not.toBeNull();

    // End jumps to 'software_git'
    await pressKey(intakeTab, 'End');
    expect(gitTab?.getAttribute('aria-selected')).toBe('true');
    expect(gitTab?.getAttribute('tabindex')).toBe('0');
    expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBe(gitTab);
    expect(allByTestIdPrefix(container, 'automation-template-card-')).toHaveLength(3);
    expect(byTestId(container, 'automation-template-card-pr_merged_done')).not.toBeNull();

    // Home jumps back to 'all'
    await pressKey(gitTab, 'Home');
    expect(allTab?.getAttribute('aria-selected')).toBe('true');
    expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBe(allTab);
    expect(allByTestIdPrefix(container, 'automation-template-card-')).toHaveLength(17);

    // ArrowLeft from 'all' wraps around to 'software_git'
    await pressKey(allTab, 'ArrowLeft');
    expect(gitTab?.getAttribute('aria-selected')).toBe('true');
    expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBe(gitTab);
  });

  it('loads a Vietnamese SME recipe into the builder and updates live KHI/NEU/THI preview on edits', async () => {
    const container = await mountStudio('vi');

    const previewSentence = byTestId(container, 'automation-builder-live-preview-sentence');
    expect(previewSentence?.textContent).toContain('KHI');
    expect(previewSentence?.textContent).toContain('THÌ');

    // Click Customize on overdue_2d_escalate to load it into the visual builder
    const loadBtn = byTestId(container, 'automation-template-load-overdue_2d_escalate');
    await clickNode(loadBtn);

    const nameInput = byTestId(container, 'automations-rule-name-input');
    const triggerSelect = byTestId(container, 'automations-rule-trigger-select');
    expect(nameInput?.value).toBe('Leo thang việc quá hạn từ 2 ngày');
    expect(triggerSelect?.options.find((opt) => opt.value === 'task.overdue')?.selected).toBe(true);

    const loadedPreview = byTestId(container, 'automation-builder-live-preview-sentence')?.textContent ?? '';
    expect(loadedPreview).toContain('KHI');
    expect(loadedPreview).toContain('công việc quá hạn');
    expect(loadedPreview).toContain('NẾU');
    expect(loadedPreview).toContain('Số ngày quá hạn >= 2 ngày');
    expect(loadedPreview).toContain('THÌ');
    expect(loadedPreview).toContain('đổi mức ưu tiên thành Cao, báo chủ dự án và đăng tin vào Thảo luận dự án');

    // Change trigger in the builder -> live preview updates immediately
    await selectOption(triggerSelect, 'milestone.completed');
    const afterTriggerChange = byTestId(container, 'automation-builder-live-preview-sentence')?.textContent ?? '';
    expect(afterTriggerChange).toContain('hoàn thành cột mốc');
    expect(afterTriggerChange).not.toContain('NẾU');
    expect(afterTriggerChange).toContain('báo chủ dự án');

    // Change first action to create_task and type a title -> live preview updates immediately
    const actionSelect = byTestId(container, 'automations-rule-action-select');
    await selectOption(actionSelect, 'create_task');
    const taskTitleInput = byTestId(container, 'automation-create-task-title-0');
    await typeInto(taskTitleInput, 'Kiểm tra nghiệm thu');
    const afterActionChange = byTestId(container, 'automation-builder-live-preview-sentence')?.textContent ?? '';
    expect(afterActionChange).toContain('tạo việc "Kiểm tra nghiệm thu"');
  });

  it('activates a recipe in 1 click via "Dùng công thức này" and renders resolved KHI/NEU/THI summary on saved rules', async () => {
    const container = await mountStudio('vi');

    // Verify recipe preview chips and 1-click button label
    const recipePreview = byTestId(container, 'automation-template-preview-milestone_done_acceptance_handoff');
    expect(recipePreview?.textContent).toContain('KHI');
    expect(recipePreview?.textContent).toContain('hoàn thành cột mốc');
    expect(recipePreview?.textContent).toContain('THÌ');
    expect(recipePreview?.textContent).toContain('Lập biên bản nghiệm thu & gửi khách ký eSign');

    const installBtn = byTestId(container, 'automation-template-install-milestone_done_acceptance_handoff');
    expect(installBtn?.textContent).toContain('Dùng công thức này');
    await clickNode(installBtn);

    expect(apiState.ruleCreateMock).toHaveBeenCalledTimes(1);
    const createdPayload = apiState.ruleCreateMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(createdPayload.triggerEvent).toBe('milestone.completed');
    expect(createdPayload.projectId).toBe(PROJECT_ID);

    // Verify saved rule card renders plain-language KHI/NEU/THI sentence with resolved names
    const savedSummary = byTestId(container, `automation-rule-summary-${RULE_ID}`)?.textContent ?? '';
    expect(savedSummary).toContain('KHI');
    expect(savedSummary).toContain('công việc quá hạn');
    expect(savedSummary).toContain('NẾU');
    expect(savedSummary).toContain('Số ngày quá hạn >= 2 ngày');
    expect(savedSummary).toContain('Cột bảng là "Chờ nghiệm thu"');
    expect(savedSummary).toContain('THÌ');
    expect(savedSummary).toContain('gắn nhãn "Gấp"');
    expect(savedSummary).toContain('giao cho Minh Phạm');
  });

  it('omits SLA Watchdog card when healthy, renders counts & 1-click recipe load when breached, and supports post_comms_message input', async () => {
    const healthyContainer = await mountStudio('vi');
    expect(byTestId(healthyContainer, 'automation-sla-watchdog-card')).toBeNull();
    await domHarness.teardownScopedDom();

    const body = domHarness.installScopedDom();
    seedCache();
    apiState.queryClient.setQueryData(['projects', 'automationSlaSummary', { projectId: PROJECT_ID }], {
      projectId: PROJECT_ID,
      overdueTasksCount: 2,
      overdue2dCount: 1,
      unassignedUrgentTasksCount: 1,
      pendingTriageCount: 4,
      pendingTriageBreachingSlaCount: 3,
      triageSlaHours: 4,
      activeSlaRulesCount: 0,
      hasCommsEscalationRule: false,
      breachedItems: [],
    });
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={apiState.queryClient}>
          <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
            <ProjectAutomationStudio
              orgSlug="hoa-sen"
              projectId={PROJECT_ID}
              canManage
              canWrite
              columns={COLUMNS}
              labels={LABELS}
              members={MEMBERS}
              cycles={CYCLES}
              customFields={CUSTOM_FIELDS}
              milestones={MILESTONES}
              enabled={false}
              showSummaryHeader
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const card = byTestId(container, 'automation-sla-watchdog-card');
    expect(card).not.toBeNull();
    expect(byTestId(container, 'automation-sla-overdue-badge')?.textContent).toContain('2');
    expect(byTestId(container, 'automation-sla-urgent-badge')?.textContent).toContain('1');
    expect(byTestId(container, 'automation-sla-triage-badge')?.textContent).toContain('3');

    // 1-click "Bật cảnh báo SLA" loads overdue_2d_escalate into builder including its post_comms_message input
    await clickNode(byTestId(container, 'automation-sla-watchdog-enable-btn'));
    expect(byTestId(container, 'automations-rule-name-input')?.value).toBe('Leo thang việc quá hạn từ 2 ngày');
    const commsInput = byTestId(container, 'automation-comms-message-2');
    expect(commsInput).not.toBeNull();
    expect(commsInput?.value).toContain('{{task.title}}');

    // Typing a custom template updates input cleanly and keeps KHI/NEU/THI preview valid
    await typeInto(commsInput, 'Cảnh báo SLA mới: {{task.title}}');
    expect(commsInput?.value).toBe('Cảnh báo SLA mới: {{task.title}}');
    expect(byTestId(container, 'automation-builder-live-preview-sentence')?.textContent).toContain(
      'đăng tin vào Thảo luận dự án',
    );
  });

  it('supports task.due_soon (daysBefore) and custom_field.changed (fieldId) triggerConfig controls and 1-click recipe install (#9408)', async () => {
    const container = await mountStudio('vi');

    const nameInput = byTestId(container, 'automations-rule-name-input');
    const triggerSelect = byTestId(container, 'automations-rule-trigger-select');

    // Select task.due_soon -> daysBefore select appears with 1..7 and defaults to 2
    await selectOption(triggerSelect, 'task.due_soon');
    const daysSelect = byTestId(container, 'automations-rule-days-before-select');
    expect(daysSelect).not.toBeNull();
    expect(byTestId(container, 'automations-rule-custom-field-select')).toBeNull();
    expect(daysSelect?.options.map((o) => o.value)).toEqual(['1', '2', '3', '4', '5', '6', '7']);
    expect(byTestId(container, 'automation-builder-live-preview-sentence')?.textContent).toContain('trước hạn 2 ngày');

    await selectOption(daysSelect, '4');
    expect(byTestId(container, 'automation-builder-live-preview-sentence')?.textContent).toContain('trước hạn 4 ngày');

    const form = container.querySelector('form');
    expect(form).not.toBeNull();
    const submitForm = async () => {
      await act(async () => {
        form?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      });
    };

    const actionSelect = byTestId(container, 'automations-rule-action-select');
    expect(actionSelect?.options.map((o) => o.value)).not.toContain('wake_mcp_agent');

    await typeInto(nameInput, 'Nhắc trước hạn 4 ngày');
    await submitForm();
    expect(apiState.ruleCreateMock).toHaveBeenCalledTimes(1);
    const dueSoonPayload = apiState.ruleCreateMock.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(dueSoonPayload.triggerEvent).toBe('task.due_soon');
    expect(dueSoonPayload.triggerConfig).toEqual({ daysBefore: 4 });

    // Select custom_field.changed -> fieldId select appears with active custom fields (and wake_mcp_agent stays disallowed)
    await selectOption(triggerSelect, 'custom_field.changed');
    expect(byTestId(container, 'automations-rule-days-before-select')).toBeNull();
    expect(byTestId(container, 'automations-rule-action-select')?.options.map((o) => o.value)).not.toContain(
      'wake_mcp_agent',
    );
    const cfSelect = byTestId(container, 'automations-rule-custom-field-select');
    expect(cfSelect).not.toBeNull();
    await selectOption(cfSelect, CUSTOM_FIELD_ID);
    expect(byTestId(container, 'automation-builder-live-preview-sentence')?.textContent).toContain('Mã hợp đồng');

    await typeInto(nameInput, 'Báo khi đổi Mã hợp đồng');
    await submitForm();
    expect(apiState.ruleCreateMock).toHaveBeenCalledTimes(2);
    const cfPayload = apiState.ruleCreateMock.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(cfPayload.triggerEvent).toBe('custom_field.changed');
    expect(cfPayload.triggerConfig).toEqual({ fieldId: CUSTOM_FIELD_ID });

    // 1-click install of due_soon_2d_high_priority_remind forwards triggerConfig: { daysBefore: 2 }
    await clickNode(byTestId(container, 'automation-template-install-due_soon_2d_high_priority_remind'));
    expect(apiState.ruleCreateMock).toHaveBeenCalledTimes(3);
    const installPayload = apiState.ruleCreateMock.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(installPayload.triggerEvent).toBe('task.due_soon');
    expect(installPayload.triggerConfig).toEqual({ daysBefore: 2 });
  });

  it('keeps budget_threshold_alert starter template manager-private by default and shows visibility note when create_task is opted into (#9584)', async () => {
    const container = await mountStudio('vi');

    // 1-click install sends manager-private notify_member (project_owner) only (no create_task)
    await clickNode(byTestId(container, 'automation-template-install-budget_threshold_alert'));
    expect(apiState.ruleCreateMock).toHaveBeenCalledTimes(1);
    const installedPayload = apiState.ruleCreateMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(installedPayload.triggerEvent).toBe('budget.threshold_crossed');
    expect(installedPayload.conditions).toEqual([]);
    expect(installedPayload.actions).toEqual([{ type: 'notify_member', target: 'project_owner' }]);

    // Customize loads only notify_member into builder without create_task or visibility warning
    await clickNode(byTestId(container, 'automation-template-load-budget_threshold_alert'));
    const triggerSelect = byTestId(container, 'automations-rule-trigger-select');
    expect(triggerSelect?.options.find((opt) => opt.value === 'budget.threshold_crossed')?.selected).toBe(true);
    expect(byTestId(container, 'automations-rule-action-select-1')).toBeNull();
    expect(byTestId(container, 'automation-create-task-title-0')).toBeNull();
    expect(byTestId(container, 'automation-budget-create-task-note-0')).toBeNull();

    // Manager can still explicitly opt into create_task and sees the board-visibility note
    const actionSelect = byTestId(container, 'automations-rule-action-select');
    await selectOption(actionSelect, 'create_task');
    const taskTitleInput = byTestId(container, 'automation-create-task-title-0');
    expect(taskTitleInput).not.toBeNull();
    const visibilityNote = byTestId(container, 'automation-budget-create-task-note-0');
    expect(visibilityNote).not.toBeNull();
    expect(visibilityNote?.textContent).toContain('hiển thị với mọi thành viên');
    const noteId = visibilityNote?.getAttribute('id');
    expect(noteId).toBeTruthy();
    expect(taskTitleInput?.getAttribute('aria-describedby')).toBe(noteId);

    // Switching trigger away from budget.threshold_crossed hides the budget-specific visibility note
    await selectOption(triggerSelect, 'milestone.completed');
    expect(byTestId(container, 'automation-budget-create-task-note-0')).toBeNull();
    expect(byTestId(container, 'automation-create-task-title-0')?.getAttribute('aria-describedby')).toBeNull();
  });
});
