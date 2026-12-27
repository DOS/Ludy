// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Slice 27 (#7830):
//   - Pure deterministic project kickoff builder (confirmed obligations, signed pricing_table, standalone fallback)
//   - Strict zProjectCreate & zProjectTaskCreate schema validation (assigneePositionId: null, ISO datetime due, UUID idempotency keys)
//   - PostSealBridgeCard Projects kickoff gating (projects installed, canEdit, confidential hr_contract/meeting_minutes exclusion)
//   - VI/EN i18n catalog completeness and zero em/en dashes
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  zId,
  zProjectCreate,
  zProjectTaskCreate,
  type SignEnvelopeObligationRecordContract,
  type SignPricingTableComputed,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  applyVyProjectKickoffSuggestion,
  buildDeterministicProjectKickoffDraft,
  buildProjectCreatePayload,
  buildProjectTaskCreatePayloads,
  deterministicKickoffUuid,
  dueDateToProjectTaskDue,
} from '../src/lib/sign-project-kickoff.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  modules: ['sign', 'finance', 'projects'] as string[],
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: testState.modules }),
}));

vi.mock('../src/lib/org-modules.ts', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/org-modules.ts')>('../src/lib/org-modules.ts');
  return {
    ...actual,
    installedModules: () => testState.modules,
  };
});

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'acme' }),
  useNavigate: () => vi.fn(),
  Link: ({ children, to, ...rest }: { children?: unknown; to?: string; [k: string]: unknown }) => (
    <a href={typeof to === 'string' ? to : '#'} {...rest}>
      {children as never}
    </a>
  ),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false } } });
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
    queryClient: testState.qc,
    client: {},
    clientForOrg: () => ({}),
    orglessClient: {},
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

const { PostSealBridgeCard } = await import('../src/components/sign/post-seal-bridge-card.tsx');

const SAMPLE_ENVELOPE = {
  id: '01900000-0000-7000-8000-000000000101',
  title: 'Hợp đồng thiết kế Website 2026',
  status: 'completed',
  sealStatus: 'sealed',
  certificateCode: 'CS-ABCD-1234-EF56',
  sourceKind: 'standalone',
  sourceId: null,
  createdAt: '2026-12-01T08:00:00.000Z',
  completedAt: '2026-12-02T09:00:00.000Z',
};

const SAMPLE_OBLIGATION: SignEnvelopeObligationRecordContract = {
  id: '01900000-0000-7000-8000-000000000201',
  orgId: '01900000-0000-7000-8000-000000000001',
  envelopeId: SAMPLE_ENVELOPE.id,
  status: 'confirmed',
  counterpartyName: 'Công ty TNHH Minh Anh',
  effectiveDate: '2026-12-03',
  expiryDate: '2027-03-01',
  renewalNoticeDays: 30,
  autoRenew: false,
  contractValue: '15000000',
  currency: 'VND',
  obligations: [
    {
      id: 'ob-1',
      title: 'Bàn giao wireframe trang chủ',
      dueDate: '2026-12-15',
      status: 'pending',
      completedAt: null,
      pageNumber: null,
      quoteExcerpt: null,
      proposedByAi: false,
    },
    {
      id: 'ob-2',
      title: 'Đã ký biên bản nhận cọc',
      dueDate: '2026-12-02',
      status: 'completed',
      completedAt: '2026-12-02T09:00:00.000Z',
      pageNumber: null,
      quoteExcerpt: null,
      proposedByAi: false,
    },
  ],
  proposal: null,
  promptVersion: null,
  confirmedBy: '01900000-0000-7000-8000-000000000010',
  confirmedAt: '2026-12-02T10:00:00.000Z',
  createdBy: '01900000-0000-7000-8000-000000000010',
  createdAt: '2026-12-02T09:30:00.000Z',
  updatedAt: '2026-12-02T10:00:00.000Z',
};

const SAMPLE_PRICING: SignPricingTableComputed = {
  packageId: 'pro',
  packageName: 'Gói Chuyên nghiệp',
  packagePrice: '10000000',
  addons: [
    {
      id: 'addon_seo',
      name: 'Tối ưu SEO cơ bản',
      qty: 1,
      unitPrice: '2000000',
      lineTotal: '2000000',
    },
  ],
  currency: 'VND',
  subtotal: '12000000',
  vatRate: '10',
  vatAmount: '1200000',
  grandTotal: '13200000',
  summaryText: 'Gói Chuyên nghiệp: 10,000,000 VND',
};

function renderWithCatalog(node: React.ReactElement, locale: 'vi' | 'en' = 'vi') {
  const props = node.props as { envelope?: { id?: string } } | null;
  const envId = props?.envelope?.id;
  if (envId && testState.qc.getQueryData(['sign', 'post-seal-state', envId]) === undefined) {
    testState.qc.setQueryData(['sign', 'post-seal-state', envId], {
      state: {
        envelopeId: envId,
        contractDirection: 'revenue',
        salesInvoiceDraftId: null,
        expenseBillRefId: null,
        projectId: null,
        crmSyncedAt: null,
        opsStatus: 'pending',
        updatedBy: null,
        updatedAt: null,
        persisted: false,
      },
    });
  }
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  testState.modules = ['sign', 'finance', 'projects'];
  testState.qc.clear();
});

afterEach(() => {
  testState.qc.clear();
  vi.restoreAllMocks();
});

describe('sign-project-kickoff pure helpers (#7830)', () => {
  it('builds deterministic draft from confirmed obligations and signed pricing table, skipping completed/unconfirmed items', () => {
    const draft = buildDeterministicProjectKickoffDraft({
      envelope: SAMPLE_ENVELOPE,
      buyerName: 'Công ty TNHH Minh Anh',
      obligation: SAMPLE_OBLIGATION,
      pricingTable: SAMPLE_PRICING,
      depositDueDays: 5,
      locale: 'vi',
    });

    expect(draft.projectName).toBe('Hợp đồng thiết kế Website 2026 - Công ty TNHH Minh Anh');
    expect(draft.projectDescription).toContain('CS-ABCD-1234-EF56');
    expect(draft.tasks).toHaveLength(3);
    expect(draft.tasks[0]?.title).toBe('Bàn giao wireframe trang chủ');
    expect(draft.tasks[0]?.dueDate).toBe('2026-12-15');
    expect(draft.tasks[1]?.title).toContain('Gói Chuyên nghiệp');
    expect(draft.tasks[2]?.title).toContain('Tối ưu SEO cơ bản');

    // Unconfirmed (proposed) obligations must never auto-populate tasks.
    const unconfirmedDraft = buildDeterministicProjectKickoffDraft({
      envelope: SAMPLE_ENVELOPE,
      buyerName: null,
      obligation: { ...SAMPLE_OBLIGATION, status: 'proposed' },
      pricingTable: null,
      depositDueDays: null,
      locale: 'en',
    });
    expect(unconfirmedDraft.tasks.some((t) => t.title.includes('wireframe'))).toBe(false);
    expect(unconfirmedDraft.tasks).toHaveLength(2);
    expect(unconfirmedDraft.tasks[0]?.title).toContain('Kick off');
  });

  it('merges Vy projectKickoff suggestions while preserving editable task rows', () => {
    const base = buildDeterministicProjectKickoffDraft({
      envelope: SAMPLE_ENVELOPE,
      buyerName: 'Công ty TNHH Minh Anh',
      obligation: null,
      pricingTable: null,
      depositDueDays: null,
      locale: 'vi',
    });
    const merged = applyVyProjectKickoffSuggestion(base, {
      projectName: 'Triển khai Website Minh Anh',
      projectDescription: 'Dự án theo hợp đồng đã ký',
      tasks: [
        { title: 'Thiết kế giao diện', description: 'Giai đoạn 1', dueDate: '2026-12-20' },
        { title: 'Nghiệm thu', description: null, dueDate: 'not-a-date' },
      ],
    });
    expect(merged.projectName).toBe('Triển khai Website Minh Anh');
    expect(merged.tasks).toHaveLength(2);
    expect(merged.tasks[0]?.dueDate).toBe('2026-12-20');
    expect(merged.tasks[1]?.dueDate).toBe('');
  });

  it('produces strict zProjectCreate and zProjectTaskCreate payloads with assigneePositionId: null and stable UUID keys', () => {
    const zCreateWithKey = zProjectCreate.extend({ idempotencyKey: zId });
    const zTaskWithKey = zProjectTaskCreate.extend({ idempotencyKey: zId });

    const projectPayloadA = buildProjectCreatePayload({
      envelopeId: SAMPLE_ENVELOPE.id,
      attemptNonce: 'attempt-1',
      projectName: 'Dự án Website Minh Anh',
      projectDescription: 'Mô tả dự án triển khai',
    });
    const projectPayloadB = buildProjectCreatePayload({
      envelopeId: SAMPLE_ENVELOPE.id,
      attemptNonce: 'attempt-1',
      projectName: 'Dự án Website Minh Anh',
      projectDescription: 'Mô tả dự án triển khai',
    });
    expect(zCreateWithKey.safeParse(projectPayloadA).success).toBe(true);
    expect(projectPayloadA.idempotencyKey).toBe(projectPayloadB.idempotencyKey);
    expect(deterministicKickoffUuid('seed-a')).not.toBe(deterministicKickoffUuid('seed-b'));

    const projectId = '01900000-0000-7000-8000-000000000777';
    const taskPayloads = buildProjectTaskCreatePayloads({
      envelopeId: SAMPLE_ENVELOPE.id,
      attemptNonce: 'attempt-1',
      projectId,
      tasks: [
        { id: 't1', selected: true, title: 'Bàn giao thiết kế', description: 'Mốc 1', dueDate: '2026-12-20' },
        { id: 't2', selected: false, title: 'Bỏ chọn', description: '', dueDate: '' },
        { id: 't3', selected: true, title: 'Nghiệm thu cuối', description: '', dueDate: '' },
      ],
    });

    expect(taskPayloads).toHaveLength(2);
    for (const payload of taskPayloads) {
      expect(zTaskWithKey.safeParse(payload).success).toBe(true);
      expect(payload.assigneePositionId).toBeNull();
    }
    expect(taskPayloads[0]?.due).toBe('2026-12-20T10:00:00.000Z');
    expect('due' in (taskPayloads[1] ?? {})).toBe(false);
    expect('description' in (taskPayloads[1] ?? {})).toBe(false);
    expect(dueDateToProjectTaskDue('2026-02-30')).toBeUndefined();
  });
});

describe('PostSealBridgeCard Projects kickoff gating (#7830)', () => {
  it('shows 1-click Projects kickoff button when projects module is installed and canEdit is true (even if finance is off)', () => {
    testState.modules = ['sign', 'projects'];
    const html = renderWithCatalog(
      <PostSealBridgeCard slug="acme" envelope={SAMPLE_ENVELOPE} deposit={null} canEdit />,
      'vi',
    );
    expect(html).toContain('post-seal-create-project-btn');
    expect(html).toContain('Tạo dự án / việc triển khai');
  });

  it('hides Projects kickoff button when projects module is off or canEdit is false', () => {
    testState.modules = ['sign', 'finance'];
    const htmlNoProjects = renderWithCatalog(
      <PostSealBridgeCard slug="acme" envelope={SAMPLE_ENVELOPE} deposit={null} canEdit />,
      'vi',
    );
    expect(htmlNoProjects).toContain('sign-post-seal-bridge-card');
    expect(htmlNoProjects).not.toContain('post-seal-create-project-btn');

    testState.modules = ['sign', 'projects'];
    const htmlReadOnly = renderWithCatalog(
      <PostSealBridgeCard slug="acme" envelope={SAMPLE_ENVELOPE} deposit={null} canEdit={false} />,
      'vi',
    );
    expect(htmlReadOnly).toBe('');
  });

  it('strictly hides PostSealBridgeCard for confidential hr_contract and meeting_minutes envelopes', () => {
    testState.modules = ['sign', 'finance', 'projects'];
    const hrHtml = renderWithCatalog(
      <PostSealBridgeCard
        slug="acme"
        envelope={{ ...SAMPLE_ENVELOPE, sourceKind: 'hr_contract' }}
        deposit={null}
        canEdit
      />,
      'vi',
    );
    expect(hrHtml).toBe('');

    const minutesHtml = renderWithCatalog(
      <PostSealBridgeCard
        slug="acme"
        envelope={{ ...SAMPLE_ENVELOPE, sourceKind: 'meeting_minutes' }}
        deposit={null}
        canEdit
      />,
      'vi',
    );
    expect(minutesHtml).toBe('');
  });
});

describe('Slice 27 VI/EN i18n keys (#7830)', () => {
  it('defines matching non-empty VI and EN keys with zero em/en dashes', () => {
    const keys = [
      'projectSectionTitle',
      'createProjectKickoffButton',
      'projectDialogTitle',
      'projectDialogSubtitle',
      'projectNameLabel',
      'projectNameRequiredError',
      'projectDescriptionLabel',
      'projectVySectionTitle',
      'projectVySuggestButton',
      'projectVyAppliedNote',
      'projectAiOffDeterministicNote',
      'projectDeterministicNote',
      'projectTasksHeading',
      'projectAddTaskButton',
      'projectNoTasksHint',
      'projectTaskToggleAria',
      'projectTaskTitleAria',
      'projectTaskTitlePlaceholder',
      'projectTaskDueAria',
      'projectTaskDescriptionAria',
      'projectTaskDescriptionPlaceholder',
      'projectRemoveTaskAria',
      'projectCancelButton',
      'projectConfirmCreateButton',
      'projectCreatedToast',
      'projectCreatedNotice',
      'openCreatedProjectLink',
    ] as const;

    const viBridge = (catalog('vi').sign as { postSealBridge: Record<string, string> }).postSealBridge;
    const enBridge = (catalog('en').sign as { postSealBridge: Record<string, string> }).postSealBridge;

    for (const key of keys) {
      expect(typeof viBridge[key]).toBe('string');
      expect(viBridge[key]?.trim().length).toBeGreaterThan(0);
      expect(typeof enBridge[key]).toBe('string');
      expect(enBridge[key]?.trim().length).toBeGreaterThan(0);
      expect(viBridge[key]).not.toMatch(/[\u2013\u2014]/);
      expect(enBridge[key]).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
