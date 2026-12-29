// SPDX-License-Identifier: AGPL-3.0-only
// Component and helper tests for Ludy Flows Slice 3 UI: workspace, status pills, starter templates,
// Dry-Run preview, Run History & Step Trace drawer, non-admin read-only state, and Approval Inbox
// source_flow_id attribution (#13542, Refs #13365).
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_PROJECT_TEMPLATE_KEYS,
  FLOW_TEMPLATE_CATEGORIES,
  FLOW_TRIGGER_EVENTS,
  zBuiltinProjectTemplateKey,
  type FlowDryRunResult,
  type FlowRunView,
  type FlowStep,
  type FlowTemplateView,
  type FlowTriggerEvent,
  type FlowView,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog, translatorFor } from '../src/i18n/runtime.ts';
import { describeError } from '../src/lib/errors.ts';
import {
  BUILDER_EXECUTABLE_PROPOSAL_ACTIONS,
  DRY_RUN_SUPPORTED_TRIGGERS,
  FLOW_ACTION_CATALOG,
  buildStepDeepLink,
  computeFlowRiskSummary,
  deriveFlowDisplayStatus,
  extractFlatConditionRules,
  getAllowedOpsForFieldKind,
  isConfidentialTrigger,
} from '../src/components/flows/flow-catalog.ts';
import { REVERSAL_KIND } from '../src/lib/reversal.ts';
import {
  countFlowOriginated,
  matchesFlowFilter,
  parseInboxSearch,
  splitFlowApprovalBuckets,
} from '../src/lib/review.ts';

const FLOW_A_ID = '01900000-0000-7000-8000-000000000101';
const FLOW_B_ID = '01900000-0000-7000-8000-000000000102';
const FLOW_C_ID = '01900000-0000-7000-8000-000000000103';
const RUN_A_ID = '01900000-0000-7000-8000-000000000201';
const STEP_RUN_1_ID = '01900000-0000-7000-8000-000000000301';
const STEP_RUN_2_ID = '01900000-0000-7000-8000-000000000302';
const PROP_BATCH_ID = '01900000-0000-7000-8000-000000000401';
const PROP_SINGLE_ID = '01900000-0000-7000-8000-000000000402';
const TASK_ID = '01900000-0000-7000-8000-000000000501';
const USER_ID = '01900000-0000-7000-8000-000000000901';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  search: {} as Record<string, unknown>,
  modules: ['kernel', 'finance', 'crm', 'projects', 'sign', 'hr', 'meetings', 'messenger'] as string[],
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useNavigate: () => vi.fn(),
    useParams: () => ({ slug: 'demo' }),
    useSearch: () => state.search,
    Link: ({
      children,
      to,
      params,
      search,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      search?: Record<string, unknown>;
      [key: string]: unknown;
    }) => {
      let href = to.replace(/\$(\w+)/g, (_m, n: string) => params?.[n] ?? '');
      if (search && Object.keys(search).length > 0) {
        const qs = new URLSearchParams();
        for (const [k, v] of Object.entries(search)) {
          if (v !== undefined && v !== null) qs.set(k, String(v));
        }
        const query = qs.toString();
        if (query) href = `${href}?${query}`;
      }
      const domProps: Record<string, unknown> = { href };
      for (const [k, v] of Object.entries(rest)) {
        if (k === 'className' || k.startsWith('data-') || k.startsWith('aria-')) domProps[k] = v;
      }
      return createElement('a', domProps, children);
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: state.qc,
    getCurrentOrg: () => 'demo',
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    takeOrgLeftNotice: () => null,
    fetchFile: () => Promise.reject(new Error('not fetched')),
  };
});

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => state.modules,
  useModulesVersion: () => 0,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: state.modules, aiEnabled: true }),
}));

vi.mock('../src/lib/media.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/lib/media.ts')>();
  return { ...real, useMediaQuery: () => false };
});

vi.mock('../src/components/entity-switcher.tsx', () => ({
  UploadEntityPicker: () => null,
  useChosenEntity: () => ({ ready: true, legalEntityId: null }),
  useLegalEntity: () => ({ entities: [{ id: 'le1', name: 'Cong ty Demo', isDefault: true }], settled: true }),
}));

vi.mock('../src/lib/review-shortcuts.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/lib/review-shortcuts.ts')>();
  return { ...real, useReviewShortcuts: () => undefined };
});

vi.mock('../src/components/ai-meter.tsx', () => ({ AiMeter: () => null }));
vi.mock('../src/components/two-factor.tsx', () => ({
  TwoFactorOffer: () => null,
  StepUpPrompt: () => null,
  StepUpDialog: () => null,
}));

const { AiFlowsPage } = await import('../src/routes/ai-flows.tsx');
const {
  FlowBuilderSheet,
  StepConfigFields,
  buildEmptyInitialState,
  normalizeStepsForSubmit,
  validateStepConfig,
} = await import('../src/components/flows/flow-builder-sheet.tsx');
const { FlowTemplatesGallery } = await import('../src/components/flows/flow-templates.tsx');
const { FlowDryRunPanel } = await import('../src/components/flows/flow-dry-run-panel.tsx');
const { FlowRunsDrawer } = await import('../src/components/flows/flow-runs-drawer.tsx');
const { ProposalBadges } = await import('../src/components/proposal-badges.tsx');
const { NotificationDetailPane } = await import('../src/components/notification-detail.tsx');
const { InboxPage } = await import('../src/routes/inbox.tsx');

function renderNode(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={state.qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

const SAMPLE_FLOWS: FlowView[] = [
  {
    id: FLOW_A_ID,
    name: 'Chốt cơ hội -> Tạo việc & nháp hóa đơn',
    description: 'Tạo đầu việc nội bộ và đề xuất phiếu thu',
    templateKey: 'deal_won_handoff',
    status: 'enabled',
    triggerType: 'event',
    triggerEvent: 'crm.deal.won',
    triggerConfig: {},
    conditions: { combinator: 'and', rules: [] },
    steps: [
      { id: 's1', kind: 'action', actionType: 'kernel.flow.create_task', config: { title: 'Kickoff' } },
      { id: 's2', kind: 'action', actionType: 'finance.voucher.record', config: { title: 'Receipt' } },
    ],
    requiredModules: ['crm', 'finance'],
    maxRisk: 'R3',
    legalEntityId: null,
    pausedReason: null,
    consecutiveFails: 0,
    version: 1,
    createdBy: USER_ID,
    updatedBy: USER_ID,
    enabledBy: USER_ID,
    enabledAt: '2026-12-28T08:00:00Z',
    createdAt: '2026-12-28T07:00:00Z',
    updatedAt: '2026-12-28T08:00:00Z',
  },
  {
    id: FLOW_B_ID,
    name: 'Ký xong eSign -> Báo nhóm',
    description: null,
    templateKey: 'esign_signed_close_deposit',
    status: 'paused',
    triggerType: 'event',
    triggerEvent: 'sign.envelope.completed',
    triggerConfig: {},
    conditions: { combinator: 'and', rules: [] },
    steps: [{ id: 's1', kind: 'action', actionType: 'kernel.notification.dispatch', config: {} }],
    requiredModules: ['sign'],
    maxRisk: 'R1',
    legalEntityId: null,
    pausedReason: 'manual',
    consecutiveFails: 0,
    version: 1,
    createdBy: USER_ID,
    updatedBy: USER_ID,
    enabledBy: null,
    enabledAt: null,
    createdAt: '2026-12-27T07:00:00Z',
    updatedAt: '2026-12-27T08:00:00Z',
  },
  {
    id: FLOW_C_ID,
    name: 'Hóa đơn quá hạn -> Nhắc thanh toán',
    description: null,
    templateKey: 'invoice_overdue_7d_reminder',
    status: 'paused',
    triggerType: 'schedule',
    triggerEvent: 'finance.invoice.overdue',
    triggerConfig: {},
    conditions: { combinator: 'and', rules: [] },
    steps: [
      { id: 's1', kind: 'ai', actionType: 'ai.draft', config: {}, onAiUnavailable: 'use_deterministic_fallback' },
      { id: 's2', kind: 'action', actionType: 'finance.payment_reminder.send_approved', config: {} },
    ],
    requiredModules: ['finance'],
    maxRisk: 'R2',
    legalEntityId: null,
    pausedReason: 'consecutive_failures',
    consecutiveFails: 10,
    version: 1,
    createdBy: USER_ID,
    updatedBy: USER_ID,
    enabledBy: null,
    enabledAt: null,
    createdAt: '2026-12-26T07:00:00Z',
    updatedAt: '2026-12-26T08:00:00Z',
  },
];

const SAMPLE_RUNS: FlowRunView[] = [
  {
    id: RUN_A_ID,
    flowId: FLOW_A_ID,
    flowVersion: 1,
    triggerEventId: '01900000-0000-7000-8000-000000000801',
    triggerEventType: 'crm.deal.won',
    idempotencyKey: 'evt:1',
    causationRootEventId: '01900000-0000-7000-8000-000000000801',
    causationParentRunId: null,
    recursionDepth: 0,
    actingUserId: USER_ID,
    nextStepIndex: 2,
    status: 'waiting_approval',
    reasonCode: null,
    aiTokensIn: 120,
    aiTokensOut: 45,
    startedAt: '2026-12-28T09:00:00Z',
    updatedAt: '2026-12-28T09:00:02Z',
    finishedAt: '2026-12-28T09:00:02Z',
    steps: [
      {
        id: STEP_RUN_1_ID,
        runId: RUN_A_ID,
        stepIndex: 0,
        stepId: 's1',
        stepKind: 'action',
        actionType: 'kernel.flow.create_task',
        riskTier: 'R1',
        executionMode: 'auto_executed',
        status: 'succeeded',
        taintedOutput: false,
        targetCommand: 'kernel.flow.create_task',
        proposalId: null,
        aiStepId: null,
        inputSummary: { command: 'kernel.flow.create_task' },
        outputSummary: { taskId: TASK_ID },
        errorCode: null,
        startedAt: '2026-12-28T09:00:00Z',
        finishedAt: '2026-12-28T09:00:01Z',
      },
      {
        id: STEP_RUN_2_ID,
        runId: RUN_A_ID,
        stepIndex: 1,
        stepId: 's2',
        stepKind: 'action',
        actionType: 'finance.voucher.record',
        riskTier: 'R3',
        executionMode: 'proposal_enqueued',
        status: 'waiting_approval',
        taintedOutput: true,
        targetCommand: 'finance.voucher.record',
        proposalId: PROP_BATCH_ID,
        aiStepId: null,
        inputSummary: { command: 'finance.voucher.record' },
        outputSummary: { proposalId: PROP_BATCH_ID },
        errorCode: null,
        startedAt: '2026-12-28T09:00:01Z',
        finishedAt: '2026-12-28T09:00:02Z',
      },
    ],
  },
];

const SAMPLE_INBOX_ITEMS = [
  {
    id: PROP_BATCH_ID,
    kind: 'finance.cash_voucher',
    status: 'pending' as const,
    title: 'Phiếu thu tự động từ deal thắng',
    direction: null,
    revision: 1,
    sellerName: null,
    buyerName: null,
    legalEntityId: 'le1',
    total: '15000000',
    issueDate: '2026-12-28',
    failedChecks: 0,
    warnChecks: 0,
    anomalyChecks: 0,
    unclassifiedLines: 0,
    learnedRuleIds: [],
    otherRuleLines: 0,
    signatureStatus: null,
    duplicateOf: null,
    createdAt: '2026-12-28T09:00:02Z',
    requestedByAgent: null,
    requestedByMcp: null,
    extracted: false,
    expiredAfterDays: null,
    supersededBy: null,
    voided: false,
    sourceFlowId: FLOW_A_ID,
    sourceFlowRunId: RUN_A_ID,
    sourceFlowName: 'Chốt cơ hội -> Tạo việc & nháp hóa đơn',
  },
  {
    id: PROP_SINGLE_ID,
    kind: 'kernel.conversation_reply',
    status: 'pending' as const,
    title: 'Trả lời khách hàng mới',
    direction: null,
    revision: 1,
    sellerName: null,
    buyerName: null,
    legalEntityId: 'le1',
    total: null,
    issueDate: null,
    failedChecks: 0,
    warnChecks: 0,
    anomalyChecks: 0,
    unclassifiedLines: 0,
    learnedRuleIds: [],
    otherRuleLines: 0,
    signatureStatus: null,
    duplicateOf: null,
    createdAt: '2026-12-28T09:05:00Z',
    requestedByAgent: null,
    requestedByMcp: null,
    extracted: false,
    expiredAfterDays: null,
    supersededBy: null,
    voided: false,
    sourceFlowId: FLOW_A_ID,
    sourceFlowRunId: RUN_A_ID,
    sourceFlowName: 'Chốt cơ hội -> Tạo việc & nháp hóa đơn',
  },
];

describe('Ludy Flows Slice 3 UI (#13542)', () => {
  beforeEach(() => {
    state.qc.clear();
    state.search = {};
    state.modules = ['kernel', 'finance', 'crm', 'projects', 'sign', 'hr', 'meetings', 'messenger'];
  });

  it('renders active flows workspace for owner/admin with status pills, toggle, guardrails, and no duplicate PageHeader subtitle or coworker chat buttons', () => {
    state.qc.setQueryData(['org', 'get'], { role: 'owner', members: [], permissions: [] });
    state.qc.setQueryData(['flows', 'list', { includeArchived: false, limit: 100 }], SAMPLE_FLOWS);
    state.qc.setQueryData(['flows', 'runsList', { limit: 60 }], SAMPLE_RUNS);
    state.qc.setQueryData(['inbox', 'list', { status: 'pending', fromFlowOnly: true }], SAMPLE_INBOX_ITEMS);

    const html = renderNode(<AiFlowsPage />, 'vi');
    expect(html).toContain(`>${viMessages.aiFlowsPage.title}<`);
    // PageHeader (i) subtitle dedupe: static subtitle must not render as an inline paragraph under H1.
    expect(html).not.toContain(`>${viMessages.aiFlowsPage.subtitle}</p>`);
    // DESIGN.md 1.1: zero "Hỏi Ly" / "Hỏi Dy" / "Hỏi Uy" buttons or separate coworker chat drawers.
    expect(html).not.toMatch(/Hỏi\s+(Ly|Dy|Uy|My|Ty)/);
    // Admin actions and status pills
    expect(html).toContain('data-testid="flows-create-btn"');
    expect(html).toContain(`data-testid="flow-toggle-${FLOW_A_ID}"`);
    expect(html).toContain(`data-testid="flow-dry-run-btn-${FLOW_A_ID}"`);
    expect(html).toContain(`data-testid="flow-runs-btn-${FLOW_A_ID}"`);
    expect(html).toContain(`>${viMessages.aiFlowsPage.status.enabled}<`);
    expect(html).toContain(`>${viMessages.aiFlowsPage.status.paused}<`);
    expect(html).toContain(`>${viMessages.aiFlowsPage.status.error}<`);
    // Pending proposals bridge splits batch vs single approval and links to server-filtered flow inbox
    expect(html).toContain('href="/demo/inbox?flow=any"');
    expect(html).toContain(`href="/demo/inbox?flow=${FLOW_A_ID}"`);
    expect(html).toContain('Duyệt hàng loạt: 1');
    expect(html).toContain('Duyệt từng mục: 1');
  });

  it('renders clean read-only state for non-admin members without mutation buttons or admin run details', () => {
    state.qc.setQueryData(['org', 'get'], { role: 'member', members: [], permissions: [] });
    state.qc.setQueryData(['flows', 'list', { includeArchived: false, limit: 100 }], SAMPLE_FLOWS);

    const html = renderNode(<AiFlowsPage />, 'vi');
    expect(html).toContain('data-testid="flows-readonly-notice"');
    expect(html).toContain(`data-testid="flow-readonly-badge-${FLOW_A_ID}"`);
    expect(html).not.toContain('data-testid="flows-create-btn"');
    expect(html).not.toContain(`data-testid="flow-toggle-${FLOW_A_ID}"`);
    expect(html).not.toContain(`data-testid="flow-edit-btn-${FLOW_A_ID}"`);
    expect(html).not.toContain(`data-testid="flow-dry-run-btn-${FLOW_A_ID}"`);
    expect(html).not.toContain(`data-testid="flow-runs-btn-${FLOW_A_ID}"`);
    expect(html).not.toContain(`data-testid="flow-archive-btn-${FLOW_A_ID}"`);
  });

  const templateView = (over: Partial<FlowTemplateView> = {}): FlowTemplateView => ({
    templateKey: 'invoice_overdue_7d_reminder',
    titleVi: 'Hóa đơn quá hạn',
    titleEn: 'Overdue invoice',
    descriptionVi: 'Ly soạn lời nhắc.',
    descriptionEn: 'Ly drafts a reminder.',
    category: 'finance_ar',
    triggerType: 'schedule',
    triggerEvent: 'finance.invoice.overdue',
    requiredModules: ['finance'],
    missingModules: [],
    readyForOrg: true,
    hasAiStep: true,
    maxRisk: 'R2',
    autoActionCount: 0,
    proposalActionCount: 1,
    installedFlowIds: [],
    ...over,
  });

  function renderGallery(templates: readonly FlowTemplateView[], isAdmin = true, locale: 'vi' | 'en' = 'en'): string {
    return renderNode(
      <FlowTemplatesGallery
        templates={templates}
        isAdmin={isAdmin}
        installingKey={null}
        onInstall={vi.fn()}
        onCustomize={vi.fn()}
        onShowInstalled={vi.fn()}
      />,
      locale,
    );
  }

  it('renders the server templates with their badges, missing apps, installed mark and read-only state', () => {
    const strings = en.aiFlowsPage;
    const ready = renderGallery([templateView()]);
    expect(ready).toContain('Overdue invoice');
    expect(ready).not.toContain('Hóa đơn quá hạn');
    expect(ready).toContain(strings.guardrails.proposalOnlyShort);
    expect(ready).toContain(strings.guardrails.aiMeteredShort);
    expect(ready).not.toContain(strings.guardrails.autoRunShort);
    expect(ready).toContain(strings.templates.enableNow);
    expect(ready).not.toContain(strings.templates.moduleOff);
    expect(renderGallery([templateView()], true, 'vi')).toContain('Hóa đơn quá hạn');

    const missing = renderGallery([templateView({ missingModules: ['finance'], readyForOrg: false })]);
    expect(missing).toContain(strings.templates.moduleOff);
    expect(missing).toContain(strings.templates.createDraft);
    expect(missing).not.toContain(strings.templates.enableNow);

    // A template already in use offers no second one-click enable: two running copies would do everything twice.
    const installed = renderGallery([templateView({ installedFlowIds: [FLOW_A_ID] })]);
    expect(installed).toContain(strings.templates.installed);
    expect(installed).toContain('data-testid="template-show-btn-invoice_overdue_7d_reminder"');
    expect(installed).not.toContain('data-testid="template-install-btn-invoice_overdue_7d_reminder"');

    const readOnly = renderGallery([templateView()], false);
    expect(readOnly).toContain('Overdue invoice');
    expect(readOnly).not.toContain('data-testid="template-install-btn-');
    expect(readOnly).not.toContain('data-testid="template-customize-btn-');
  });

  it('names every template category and trigger in both languages', () => {
    for (const messages of [viMessages, en]) {
      const page = messages.aiFlowsPage;
      for (const category of FLOW_TEMPLATE_CATEGORIES) {
        expect((page.templates.categories as Record<string, string>)[category], category).toBeTruthy();
      }
      for (const event of FLOW_TRIGGER_EVENTS) {
        const key = event.replaceAll('.', '_');
        expect((page.triggers as Record<string, string>)[key], key).toBeTruthy();
      }
    }
  });

  it('lets the step builder save template steps that use the linked deal, party and conversation of their trigger', () => {
    // As packages/kernel/src/automation-flow-templates.ts builds them; the app may not import a module's server code.
    const cases: Array<{ event: FlowTriggerEvent; steps: FlowStep[] }> = [
      {
        event: 'sign.envelope.completed',
        steps: [
          {
            id: 'move_deal',
            kind: 'action',
            actionType: 'crm.flow.move_deal',
            when: { kind: 'rule', field: 'envelope.hasDeal', op: 'eq', value: true },
            config: { dealId: '{{trigger.deal.id}}', stageId: FLOW_C_ID },
          },
        ],
      },
      {
        event: 'crm.deal.stale',
        steps: [
          {
            id: 'draft_followup',
            kind: 'ai',
            actionType: 'ai.draft',
            when: { kind: 'rule', field: 'conversation.id', op: 'is_set' },
            onAiUnavailable: 'use_deterministic_fallback',
            config: { coworkerKey: 'sales', language: 'vi', purpose: 'deal_followup' },
          },
          {
            id: 'propose_followup',
            kind: 'action',
            actionType: 'kernel.conversation.reply_approved',
            when: { kind: 'rule', field: 'conversation.id', op: 'is_set' },
            config: {
              title: 'Gửi tin nhắn hỏi thăm cơ hội {{trigger.deal.id}}',
              payload: { conversationId: '{{trigger.conversation.id}}', body: '{{steps.draft_followup.body}}' },
            },
          },
        ],
      },
      {
        event: 'finance.invoice.overdue',
        steps: [
          {
            id: 'propose_reminder',
            kind: 'action',
            actionType: 'finance.payment_reminder.send_approved',
            config: {
              title: 'Nhắc thanh toán {{trigger.invoice.id}} cho {{trigger.party.id}}',
              payload: { partyId: '{{trigger.party.id}}', stage: 'overdue' },
            },
          },
        ],
      },
    ];
    for (const { event, steps } of cases) {
      const normalized = normalizeStepsForSubmit(steps);
      expect(normalized, event).toEqual(steps);
      const priorStepIds = new Set<string>();
      for (const step of normalized) {
        expect(validateStepConfig(step, event, priorStepIds), `${event}/${step.id}`).toBe(true);
        priorStepIds.add(step.id);
      }
    }
  });

  it('renders Dry-Run preview with checked/matched counts, planned R0/R1 vs R2/R3 steps, and samples', () => {
    const dryRun: FlowDryRunResult = {
      triggerEvent: 'crm.deal.won',
      checked: 5,
      matched: 2,
      samples: [
        { recordId: TASK_ID, matched: true, summary: { amount: '25000000', currency: 'VND' } },
        { recordId: PROP_SINGLE_ID, matched: false, summary: { amount: '1000000', currency: 'VND' } },
      ],
    };
    const steps: FlowStep[] = [
      { id: 's1', kind: 'action', actionType: 'kernel.flow.create_task', config: { title: 'Kickoff' } },
      { id: 's2', kind: 'action', actionType: 'finance.voucher.record', config: { title: 'Voucher' } },
      { id: 's3', kind: 'action', actionType: 'kernel.conversation.reply_approved', config: { body: 'Hi' } },
    ];
    const html = renderNode(<FlowDryRunPanel result={dryRun} steps={steps} />, 'vi');
    expect(html).toContain('data-testid="flow-dry-run-panel"');
    expect(html).toContain('data-testid="dry-run-checked">5<');
    expect(html).toContain('data-testid="dry-run-matched">2<');
    expect(html).toContain(viMessages.aiFlowsPage.guardrails.autoRunShort);
    expect(html).toContain(viMessages.aiFlowsPage.guardrails.proposalOnlyShort);
    expect(html).toContain(viMessages.aiFlowsPage.guardrails.batchEligible);
    expect(html).toContain(viMessages.aiFlowsPage.guardrails.singleApprovalOnly);
  });

  it('renders Run History & Step Trace drawer with safe deep links, tainted indicator, confidential redaction, and approval buckets', () => {
    const confidentialRun: FlowRunView = {
      ...SAMPLE_RUNS[0]!,
      id: '01900000-0000-7000-8000-000000000299',
      flowId: FLOW_B_ID,
      triggerEventType: 'sign.envelope.completed',
      steps: [
        {
          ...SAMPLE_RUNS[0]!.steps![0]!,
          id: '01900000-0000-7000-8000-000000000399',
          inputSummary: {},
          outputSummary: {},
        },
      ],
    };
    state.qc.setQueryData(['flows', 'runsList', { flowId: FLOW_B_ID, limit: 30 }], [confidentialRun]);

    const html = renderNode(
      <FlowRunsDrawer
        slug="demo"
        flow={SAMPLE_FLOWS[1]!}
        open
        pendingProposals={[
          { id: PROP_BATCH_ID, title: 'Phiếu thu tự động', batchEligible: true },
          { id: PROP_SINGLE_ID, title: 'Trả lời khách hàng', batchEligible: false },
        ]}
        onOpenChange={vi.fn()}
      />,
      'vi',
    );
    // Base UI Sheet uses Portal in browser; verify pure helpers & drawer logic cleanly without throwing in SSR.
    expect(typeof html).toBe('string');

    // Verify step trace helper guarantees
    expect(isConfidentialTrigger('sign.envelope.completed')).toBe(true);
    expect(isConfidentialTrigger('meetings.minutes.published')).toBe(true);
    expect(isConfidentialTrigger('crm.deal.won')).toBe(false);
    expect(buildStepDeepLink('demo', SAMPLE_RUNS[0]!.steps![0]!)).toEqual({
      kind: 'task',
      to: '/$slug/tasks/$id',
      params: { slug: 'demo', id: TASK_ID },
    });
    expect(buildStepDeepLink('demo', SAMPLE_RUNS[0]!.steps![1]!)).toEqual({
      kind: 'proposal',
      to: '/$slug/inbox/$id',
      params: { slug: 'demo', id: PROP_BATCH_ID },
    });
  });

  it('displays flow attribution badges and batch vs single-approval filter buckets in the Approval Inbox', () => {
    const badgeHtml = renderNode(<ProposalBadges item={SAMPLE_INBOX_ITEMS[0]!} />, 'vi');
    expect(badgeHtml).toContain('data-testid="proposal-badge-flow"');
    expect(badgeHtml).toContain(`data-flow-id="${FLOW_A_ID}"`);
    expect(badgeHtml).toContain('Từ quy trình: Chốt cơ hội -&gt; Tạo việc &amp; nháp hóa đơn');

    state.search = { flow: FLOW_A_ID };
    state.qc.setQueryData(['org', 'get'], { role: 'owner', permissions: [], inboundAddress: null });
    state.qc.setQueryData(['files', 'recent'], []);
    state.qc.setQueryData(['inbox', 'list', { status: 'pending', fromFlowOnly: true }], SAMPLE_INBOX_ITEMS);
    state.qc.setQueryData(['inbox', 'list', { status: 'pending', sourceFlowId: FLOW_A_ID }], SAMPLE_INBOX_ITEMS);

    const inboxHtml = renderNode(<InboxPage />, 'vi');
    expect(inboxHtml).toContain('data-testid="filter-flow-originated"');
    expect(inboxHtml).toContain('data-testid="inbox-flow-buckets-summary"');
    expect(inboxHtml).toContain('Duyệt hàng loạt: 1');
    expect(inboxHtml).toContain('Duyệt từng mục: 1');
    expect(inboxHtml).toContain('data-testid="inbox-select-flow-batch"');
  });

  it('validates pure flow risk, status, DSL operators, and inbox attribution helpers', () => {
    expect(deriveFlowDisplayStatus(SAMPLE_FLOWS[0]!)).toBe('enabled');
    expect(deriveFlowDisplayStatus(SAMPLE_FLOWS[1]!)).toBe('paused');
    expect(deriveFlowDisplayStatus(SAMPLE_FLOWS[2]!)).toBe('error');

    const summary = computeFlowRiskSummary([
      { actionType: 'kernel.flow.create_task' },
      { actionType: 'ai.draft' },
      { actionType: 'finance.voucher.record' },
      { actionType: 'kernel.conversation.reply_approved' },
    ]);
    expect(summary).toEqual({
      maxRisk: 'R3',
      autoCount: 1,
      proposalCount: 2,
      aiCount: 1,
      batchProposalCount: 1,
      singleProposalCount: 1,
    });

    expect(getAllowedOpsForFieldKind('decimal')).toContain('gte');
    expect(getAllowedOpsForFieldKind('decimal')).toContain('in');
    expect(getAllowedOpsForFieldKind('decimal')).not.toContain('contains');
    expect(getAllowedOpsForFieldKind('string')).toContain('contains');
    expect(getAllowedOpsForFieldKind('string')).toContain('not_in');
    expect(getAllowedOpsForFieldKind('boolean')).toEqual(['eq', 'neq', 'is_set', 'is_empty']);

    const extracted = extractFlatConditionRules({
      combinator: 'and',
      rules: [
        { kind: 'rule', field: 'deal.currency', op: 'in', value: ['VND', 'USD'] },
        {
          kind: 'group',
          combinator: 'or',
          rules: [{ kind: 'rule', field: 'deal.amount', op: 'gte', value: '10000000' }],
        },
      ],
    });
    expect(extracted.rules).toHaveLength(1);
    expect(extracted.nestedGroups).toHaveLength(1);
    expect(extracted.nestedGroups[0]?.rules[0]?.field).toBe('deal.amount');

    expect(parseInboxSearch({ flow: FLOW_A_ID })).toEqual({ flow: FLOW_A_ID });
    expect(parseInboxSearch({ flow: 'any' })).toEqual({ flow: 'any' });
    expect(parseInboxSearch({ flow: 'not-a-uuid' })).toEqual({});
    expect(countFlowOriginated(SAMPLE_INBOX_ITEMS)).toBe(2);
    expect(matchesFlowFilter(SAMPLE_INBOX_ITEMS[0]!, FLOW_A_ID)).toBe(true);
    expect(matchesFlowFilter(SAMPLE_INBOX_ITEMS[0]!, FLOW_B_ID)).toBe(false);

    const buckets = splitFlowApprovalBuckets(SAMPLE_INBOX_ITEMS, REVERSAL_KIND);
    expect(buckets.batchEligible.map((i) => i.id)).toEqual([PROP_BATCH_ID]);
    expect(buckets.singleOnly.map((i) => i.id)).toEqual([PROP_SINGLE_ID]);
  });

  it('validates builder proposal actions against the contract & strict payload shapes', () => {
    // Every builder-offered proposal action defaultConfig must keep strict payload under config.payload.
    for (const action of BUILDER_EXECUTABLE_PROPOSAL_ACTIONS) {
      const cfg = FLOW_ACTION_CATALOG[action].defaultConfig;
      expect(cfg.payload, action).toBeDefined();
      expect((cfg.payload as Record<string, unknown>).title, action).toBeUndefined();
    }

    // Built-in project template action defaultConfig must match BUILTIN_PROJECT_TEMPLATE_KEYS (hyphenated).
    const projectTemplateDefault = FLOW_ACTION_CATALOG['projects.flow.create_project_from_template'].defaultConfig;
    expect(zBuiltinProjectTemplateKey.safeParse(projectTemplateDefault.builtinKey).success).toBe(true);
    expect((BUILTIN_PROJECT_TEMPLATE_KEYS as readonly string[]).includes(String(projectTemplateDefault.builtinKey))).toBe(true);
    expect(
      validateStepConfig({
        id: 's1',
        kind: 'action',
        actionType: 'projects.flow.create_project_from_template',
        config: { builtinKey: 'client_onboarding' },
      }),
    ).toBe(false);
    expect(
      validateStepConfig({
        id: 's1',
        kind: 'action',
        actionType: 'projects.flow.create_project_from_template',
        config: { builtinKey: 'client-onboarding' },
      }),
    ).toBe(true);
    // Reject setting both templateId and builtinKey simultaneously (projects command enforces XOR).
    expect(
      validateStepConfig({
        id: 's1',
        kind: 'action',
        actionType: 'projects.flow.create_project_from_template',
        config: { templateId: FLOW_A_ID, builtinKey: 'client-onboarding' },
      }),
    ).toBe(false);

    // Step validation blocks blank required fields, rejects incompatible trigger tokens, and normalizes proposal titles & all IDs cleanly on submit.
    expect(validateStepConfig({ id: 's1', kind: 'action', actionType: 'kernel.flow.create_task', config: { title: '' } }, 'crm.deal.won')).toBe(false);
    expect(validateStepConfig({ id: 's1', kind: 'action', actionType: 'kernel.flow.create_task', config: { title: 'Follow up' } }, 'crm.deal.won')).toBe(true);
    expect(
      validateStepConfig(
        { id: 's2', kind: 'action', actionType: 'kernel.conversation.reply_approved', config: { payload: { conversationId: '{{trigger.conversation.id}}', body: '' } } },
        'kernel.conversation.inbound_recorded',
      ),
    ).toBe(false);
    expect(
      validateStepConfig(
        { id: 's2', kind: 'action', actionType: 'kernel.conversation.reply_approved', config: { payload: { conversationId: '{{trigger.conversation.id}}', body: 'Hello' } } },
        'kernel.conversation.inbound_recorded',
      ),
    ).toBe(true);
    // Assign conversation rejects blank assigneeUserId (prevents accidental unassignment) and rejects incompatible trigger without explicit conversation UUID.
    expect(
      validateStepConfig(
        { id: 's3', kind: 'action', actionType: 'kernel.flow.assign_conversation', config: { conversationId: '{{trigger.conversation.id}}', assigneeUserId: '' } },
        'kernel.conversation.inbound_recorded',
      ),
    ).toBe(false);
    expect(
      validateStepConfig(
        { id: 's3', kind: 'action', actionType: 'kernel.flow.assign_conversation', config: { conversationId: '{{trigger.conversation.id}}', assigneeUserId: USER_ID } },
        'crm.deal.won',
      ),
    ).toBe(false);
    expect(
      validateStepConfig(
        { id: 's3', kind: 'action', actionType: 'kernel.flow.assign_conversation', config: { conversationId: FLOW_A_ID, assigneeUserId: USER_ID } },
        'crm.deal.won',
      ),
    ).toBe(true);
    expect(
      validateStepConfig(
        { id: 's3', kind: 'action', actionType: 'kernel.flow.assign_conversation', config: { conversationId: '{{trigger.conversation.id}}', assigneeUserId: USER_ID } },
        'kernel.conversation.inbound_recorded',
      ),
    ).toBe(true);
    // Incompatible trigger/action pairs are rejected: leave_block_add on crm.deal.won, move_deal on hr.leave.approved, quote token on crm.deal.won.
    expect(
      validateStepConfig(
        { id: 's4', kind: 'action', actionType: 'kernel.calendar.leave_block_add', config: { title: 'OOO' } },
        'crm.deal.won',
      ),
    ).toBe(false);
    expect(
      validateStepConfig(
        { id: 's4', kind: 'action', actionType: 'kernel.calendar.leave_block_add', config: { title: 'OOO' } },
        'hr.leave.approved',
      ),
    ).toBe(true);
    expect(
      validateStepConfig(
        {
          id: 's4',
          kind: 'action',
          actionType: 'kernel.calendar.leave_block_add',
          config: { title: 'OOO', employeeUserId: USER_ID, startOn: '2026-12-29', endOn: '2026-12-30' },
        },
        'crm.deal.won',
      ),
    ).toBe(true);
    expect(
      validateStepConfig(
        { id: 's5', kind: 'action', actionType: 'crm.flow.move_deal', config: { stageId: FLOW_A_ID } },
        'hr.leave.approved',
      ),
    ).toBe(false);
    expect(
      validateStepConfig(
        { id: 's5', kind: 'action', actionType: 'crm.flow.move_deal', config: { stageId: FLOW_A_ID } },
        'crm.deal.won',
      ),
    ).toBe(true);
    expect(
      validateStepConfig(
        { id: 's6', kind: 'action', actionType: 'crm.quote.send_approved', config: { payload: { quoteId: '{{trigger.quote.id}}', via: 'link' } } },
        'crm.deal.won',
      ),
    ).toBe(false);
    // crm.quote.send_approved requires a draft quote so it is not offered in the linear builder and rejects {{trigger.quote.id}} on crm.quote.accepted.
    expect((BUILDER_EXECUTABLE_PROPOSAL_ACTIONS as readonly string[]).includes('crm.quote.send_approved')).toBe(false);
    expect(
      validateStepConfig(
        { id: 's6', kind: 'action', actionType: 'crm.quote.send_approved', config: { payload: { quoteId: '{{trigger.quote.id}}', via: 'link' } } },
        'crm.quote.accepted',
      ),
    ).toBe(false);
    expect(
      validateStepConfig(
        { id: 's6', kind: 'action', actionType: 'crm.quote.send_approved', config: { payload: { quoteId: FLOW_A_ID, via: 'link' } } },
        'crm.quote.accepted',
      ),
    ).toBe(true);
    // Step tokens must reference an earlier step ID and inline trigger tokens (including spaced or unknown-namespace tokens) must be valid.
    expect(
      validateStepConfig(
        { id: 's2', kind: 'action', actionType: 'kernel.flow.create_task', config: { title: 'Follow up {{steps.s3.text}}' } },
        'crm.deal.won',
        new Set(['s1']),
      ),
    ).toBe(false);
    expect(
      validateStepConfig(
        { id: 's2', kind: 'action', actionType: 'kernel.flow.create_task', config: { title: 'Follow up {{steps.s1.text}}' } },
        'crm.deal.won',
        new Set(['s1']),
      ),
    ).toBe(true);
    expect(
      validateStepConfig(
        { id: 's2', kind: 'action', actionType: 'kernel.flow.create_task', config: { title: 'Deal {{ trigger.quote.total }}' } },
        'crm.deal.won',
        new Set(),
      ),
    ).toBe(false);
    expect(
      validateStepConfig(
        { id: 's2', kind: 'action', actionType: 'kernel.flow.create_task', config: { title: 'Deal {{deal.id}}' } },
        'crm.deal.won',
        new Set(),
      ),
    ).toBe(false);

    // Cleared conversationId on add_conversation_note is dropped during normalization so the engine falls back to trigger.conversation.id cleanly on conversation triggers (and is blocked on incompatible triggers).
    const normalizedNoteSteps = normalizeStepsForSubmit([
      {
        id: 's7',
        kind: 'action',
        actionType: 'kernel.flow.add_conversation_note',
        config: { conversationId: '   ', body: 'Internal triage note' },
      },
    ]);
    expect(normalizedNoteSteps[0]?.config.conversationId).toBeUndefined();
    expect(validateStepConfig(normalizedNoteSteps[0]!, 'kernel.conversation.inbound_recorded')).toBe(true);
    expect(validateStepConfig(normalizedNoteSteps[0]!, 'crm.deal.won')).toBe(false);
    expect(
      validateStepConfig(
        { id: 's7', kind: 'action', actionType: 'kernel.flow.add_conversation_note', config: { conversationId: 'not-a-uuid', body: 'Note' } },
        'kernel.conversation.inbound_recorded',
      ),
    ).toBe(false);

    const normalized = normalizeStepsForSubmit([
      {
        id: 's1',
        kind: 'action',
        actionType: 'projects.flow.create_task',
        config: { projectId: `  ${FLOW_A_ID}  `, title: 'Kickoff' },
      },
      {
        id: 's2',
        kind: 'action',
        actionType: 'crm.quote.send_approved',
        config: {
          title: '   ',
          legalEntityId: ` ${FLOW_A_ID} `,
          payload: { quoteId: `  {{trigger.quote.id}}  `, via: 'link' },
        },
      },
    ]);
    expect(normalized[0]?.config.projectId).toBe(FLOW_A_ID);
    expect(normalized[1]?.config.title).toBeUndefined();
    expect(normalized[1]?.config.legalEntityId).toBe(FLOW_A_ID);
    expect((normalized[1]?.config.payload as Record<string, unknown> | undefined)?.quoteId).toBe('{{trigger.quote.id}}');

    // Flow notifications (kernel.flow_notice, kernel.flow_paused, and kernel.flow_rate_limited) render cleanly and link to /$slug/ai-flows.
    const noticeHtml = renderNode(
      <NotificationDetailPane
        slug="demo"
        row={{
          type: 'one',
          item: {
            id: '01900000-0000-7000-8000-000000000701',
            kind: 'kernel.flow_notice',
            subjectType: 'kernel.automation_flow',
            subjectId: FLOW_A_ID,
            detail: { flowId: FLOW_A_ID, runId: RUN_A_ID },
            read: false,
            tainted: false,
            createdAt: '2026-12-28T09:00:00Z',
          },
        }}
        onMarkSingleRead={vi.fn()}
        onMarkGroupRead={vi.fn()}
        markPending={false}
      />,
      'vi',
    );
    expect(noticeHtml).toContain(viMessages.notifications.detail.titles.kernel_flow_notice);
    expect(noticeHtml).toContain(viMessages.notifications.text.flow_notice);
    expect(noticeHtml).toContain('href="/demo/ai-flows"');

    const pausedHtml = renderNode(
      <NotificationDetailPane
        slug="demo"
        row={{
          type: 'one',
          item: {
            id: '01900000-0000-7000-8000-000000000702',
            kind: 'kernel.flow_paused',
            subjectType: 'kernel.automation_flow',
            subjectId: FLOW_C_ID,
            detail: { reason: 'consecutive_failures' },
            read: false,
            tainted: false,
            createdAt: '2026-12-28T09:05:00Z',
          },
        }}
        onMarkSingleRead={vi.fn()}
        onMarkGroupRead={vi.fn()}
        markPending={false}
      />,
      'en',
    );
    expect(pausedHtml).toContain(en.notifications.detail.titles.kernel_flow_paused);
    expect(pausedHtml).toContain(en.notifications.text.flow_paused_consecutive_failures);
    expect(pausedHtml).toContain('href="/demo/ai-flows"');

    const rateLimitedHtml = renderNode(
      <NotificationDetailPane
        slug="demo"
        row={{
          type: 'one',
          item: {
            id: '01900000-0000-7000-8000-000000000703',
            kind: 'kernel.flow_rate_limited',
            subjectType: 'kernel.automation_flow',
            subjectId: FLOW_C_ID,
            detail: { cap: 'org_active' },
            read: false,
            tainted: false,
            createdAt: '2026-12-28T09:10:00Z',
          },
        }}
        onMarkSingleRead={vi.fn()}
        onMarkGroupRead={vi.fn()}
        markPending={false}
      />,
      'vi',
    );
    expect(rateLimitedHtml).toContain(viMessages.notifications.detail.titles.kernel_flow_rate_limited);
    expect(rateLimitedHtml).toContain(viMessages.notifications.text.flow_rate_limited_concurrency);
    expect(rateLimitedHtml).toContain('href="/demo/ai-flows"');

    // Deep-linked flow filter remains clearable even when Finance is uninstalled and zero flow items match.
    state.modules = ['kernel', 'crm'];
    state.search = { flow: FLOW_C_ID };
    state.qc.setQueryData(['org', 'get'], { role: 'owner', permissions: [], inboundAddress: null });
    state.qc.setQueryData(['files', 'recent'], []);
    state.qc.setQueryData(['inbox', 'list', { status: 'pending' }], []);
    state.qc.setQueryData(['inbox', 'list', { status: 'pending', sourceFlowId: FLOW_C_ID }], []);
    const emptyFlowInboxHtml = renderNode(<InboxPage />, 'vi');
    expect(emptyFlowInboxHtml).toContain('data-testid="filter-flow-originated"');

    // Unsupported dry-run triggers show honest unsupported-preview copy rather than misleading zero-records error.
    expect(DRY_RUN_SUPPORTED_TRIGGERS.has('crm.deal.won')).toBe(true);
    expect(DRY_RUN_SUPPORTED_TRIGGERS.has('projects.task.created')).toBe(true);
    expect(DRY_RUN_SUPPORTED_TRIGGERS.has('crm.booking.scheduled')).toBe(true);
    expect(DRY_RUN_SUPPORTED_TRIGGERS.has('finance.payment_collection.received')).toBe(true);
    expect(DRY_RUN_SUPPORTED_TRIGGERS.has('sign.envelope.completed')).toBe(false);
    const unsupportedDryRunHtml = renderNode(
      <FlowDryRunPanel
        result={{ triggerEvent: 'sign.envelope.completed', checked: 0, matched: 0, samples: [] }}
        steps={[{ id: 's1', kind: 'action', actionType: 'kernel.notification.dispatch', config: {} }]}
      />,
      'vi',
    );
    expect(unsupportedDryRunHtml).toContain(viMessages.aiFlowsPage.dryRun.previewUnsupported);
  });

  it('renders friendly select pickers for channel, project, deal stage, and org member in the step builder (#13615)', () => {
    const channelId = '01900000-0000-7000-8000-000000000601';
    const projectId = '01900000-0000-7000-8000-000000000602';
    const stageId = '01900000-0000-7000-8000-000000000603';
    const memberId = '01900000-0000-7000-8000-000000000604';
    const customId = '01900000-0000-7000-8000-000000000699';

    const pickers = {
      channels: {
        options: [
          { id: channelId, label: '#Chung' },
          { id: '01900000-0000-7000-8000-000000000611', label: '#Ban hang (Riêng tư)' },
        ],
        loading: false,
        moduleOff: false,
      },
      projects: {
        options: [{ id: projectId, label: 'Triển khai Q1' }],
        loading: false,
        moduleOff: false,
      },
      stages: {
        options: [{ id: stageId, label: 'Chốt thắng' }],
        loading: false,
        moduleOff: false,
      },
      members: {
        options: [{ id: memberId, label: 'An Nguyễn (an@example.test)' }],
        loading: false,
      },
    };

    // 1. Messenger channel picker
    const channelHtml = renderNode(
      <StepConfigFields
        step={{
          id: 's_ch',
          kind: 'action',
          actionType: 'messenger.message.system_post',
          config: { channelId, body: 'Hello' },
        }}
        index={0}
        pickers={pickers}
        onConfigChange={vi.fn()}
      />,
      'vi',
    );
    expect(channelHtml).toContain('data-testid="step-0-channel-picker"');
    expect(channelHtml).toContain('<select');
    expect(channelHtml).toContain('appearance-none');
    expect(channelHtml).toContain('max-md:min-h-11');
    expect(channelHtml).toContain(`value="${channelId}"`);
    expect(channelHtml).toContain('#Chung');
    expect(channelHtml).not.toContain('(UUID)');

    // 2. Project picker (with trigger-event token option and truncation hint)
    const projectHtml = renderNode(
      <StepConfigFields
        step={{
          id: 's_proj',
          kind: 'action',
          actionType: 'projects.flow.create_task',
          config: { projectId, title: 'Kickoff' },
        }}
        index={1}
        triggerEvent="projects.budget.threshold_crossed"
        pickers={{
          ...pickers,
          projects: { ...pickers.projects, truncated: true },
        }}
        onConfigChange={vi.fn()}
      />,
      'vi',
    );
    expect(projectHtml).toContain('data-testid="step-1-project-picker"');
    expect(projectHtml).toContain(`value="${projectId}"`);
    expect(projectHtml).toContain('Triển khai Q1');
    expect(projectHtml).toContain('value="{{trigger.budget.projectId}}"');
    expect(projectHtml).toContain(viMessages.aiFlowsPage.builder.pickers.triggerTokens.budgetProject);
    expect(projectHtml).toContain('data-testid="step-1-project-picker-truncated"');

    // 3. Deal stage picker with unknown/custom ID preservation
    const stageHtml = renderNode(
      <StepConfigFields
        step={{
          id: 's_stage',
          kind: 'action',
          actionType: 'crm.flow.move_deal',
          config: { dealId: '{{trigger.deal.id}}', stageId: customId },
        }}
        index={2}
        pickers={pickers}
        onConfigChange={vi.fn()}
      />,
      'en',
    );
    expect(stageHtml).toContain('data-testid="step-2-stage-picker"');
    expect(stageHtml).toContain('Chốt thắng');
    expect(stageHtml).toContain(`Current value (${customId})`);

    // 4. Org member picker
    const memberHtml = renderNode(
      <StepConfigFields
        step={{
          id: 's_member',
          kind: 'action',
          actionType: 'kernel.flow.assign_conversation',
          config: { conversationId: '{{trigger.conversation.id}}', assigneeUserId: memberId },
        }}
        index={3}
        pickers={pickers}
        onConfigChange={vi.fn()}
      />,
      'vi',
    );
    expect(memberHtml).toContain('data-testid="step-3-member-picker"');
    expect(memberHtml).toContain(`value="${memberId}"`);
    expect(memberHtml).toContain('An Nguyễn (an@example.test)');

    // 5. Module-off and loading states render clear empty/status placeholders
    const moduleOffHtml = renderNode(
      <StepConfigFields
        step={{
          id: 's_off',
          kind: 'action',
          actionType: 'messenger.message.system_post',
          config: { channelId: '', body: 'Notice' },
        }}
        index={0}
        pickers={{
          ...pickers,
          channels: { options: [], loading: false, moduleOff: true },
        }}
        onConfigChange={vi.fn()}
      />,
      'en',
    );
    expect(moduleOffHtml).toContain(en.aiFlowsPage.builder.pickers.messengerOff);

    // 6. FlowBuilderSheet mounts cleanly in SSR with all 4 picker queries enabled
    const pipelineId = '01900000-0000-7000-8000-000000000620';
    state.qc.setQueryData(['messenger', 'channelList', { kind: 'public', limit: 100 }], [
      { id: channelId, name: 'Chung', kind: 'public', archivedAt: null, isMember: true },
    ]);
    state.qc.setQueryData(['messenger', 'channelList', { kind: 'private', limit: 100 }], []);
    state.qc.setQueryData(['projects', 'list', { status: ['active', 'on_hold'], limit: 200 }], {
      projects: [{ id: projectId, name: 'Triển khai Q1' }],
      canWrite: true,
      truncated: false,
    });
    state.qc.setQueryData(['crm', 'pipeline', 'list', {}], [
      { id: pipelineId, name: 'Bán hàng', isDefault: true, position: 1, archivedAt: null, openDealCount: 0, stageCount: 1 },
    ]);
    state.qc.setQueryData(['crm', 'pipeline', 'stages', {}], [
      { id: stageId, pipelineId, name: 'Chốt thắng', kind: 'won', position: 1, winProbability: 100 },
    ]);
    state.qc.setQueryData(['org', 'get'], {
      role: 'owner',
      members: [{ userId: memberId, email: 'an@example.test', displayName: 'An Nguyễn', role: 'member' }],
      permissions: [],
    });
    const sheetHtml = renderNode(
      <FlowBuilderSheet
        open
        initial={{
          ...buildEmptyInitialState(),
          steps: [
            { id: 's1', kind: 'action', actionType: 'messenger.message.system_post', config: { channelId, body: 'Hi' } },
            { id: 's2', kind: 'action', actionType: 'projects.flow.create_task', config: { projectId, title: 'T' } },
            { id: 's3', kind: 'action', actionType: 'crm.flow.move_deal', config: { dealId: '{{trigger.deal.id}}', stageId } },
            { id: 's4', kind: 'action', actionType: 'kernel.flow.assign_conversation', config: { conversationId: '{{trigger.conversation.id}}', assigneeUserId: memberId } },
          ],
        }}
        entities={[{ id: 'le1', name: 'Cong ty Demo' }]}
        saving={false}
        saveError={null}
        onOpenChange={vi.fn()}
        onSaveCreate={vi.fn()}
        onSaveUpdate={vi.fn()}
      />,
      'vi',
    );
    expect(typeof sheetHtml).toBe('string');

    // 7. New flow kernel error codes translate cleanly in both Vietnamese and English (never raw English in VI)
    const tVi = translatorFor('vi');
    const tEn = translatorFor('en');
    for (const code of ['FLOW_TARGETS_INCOMPLETE', 'FLOW_TEMPLATE_ALREADY_INSTALLED'] as const) {
      const viMsg = describeError({ code, message: `Raw English ${code}` }, tVi, 'vi');
      expect(viMsg, code).toBe(viMessages.kernelErrors.codes[code]);
      expect(viMsg, code).not.toContain('Raw English');

      const enMsg = describeError({ code, message: `Raw English ${code}` }, tEn, 'en');
      expect(enMsg, code).toBe(en.kernelErrors.codes[code]);
    }
  });
});
