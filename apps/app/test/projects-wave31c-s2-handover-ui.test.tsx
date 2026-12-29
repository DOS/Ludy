// SPDX-License-Identifier: AGPL-3.0-only
// Unit & SSR DOM tests for Wave 31C Slice 2 (#10194):
// - Pure handover pack helpers (title extraction/application, milestone summary, exact Decimal billed total, portal handover detection)
// - Lazy ProjectHandoverPackDrawer (null when closed, empty state, Tab 1 client-safe metrics & publish guards,
//   Tab 2 internal retro editors, manager-only internalMargin visibility, masked-null savedWikiNoteId safety, Slice 3 @Vy slots)
// - Strictly client-safe HandoverPackPrintDialog (zero internal margin/cost/retro leakage)
// - PublicPortalView highlighted Handover Pack section with safe Markdown rendering and XSS escaping.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type {
  ProjectHandoverPack,
  ProjectHandoverPackListResult,
  ProjectPortalLinkItem,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import type { PublicPortalState } from '../src/routes/portal.$token.tsx';

vi.stubGlobal('window', {
  location: { origin: 'https://app.ludy.test', hash: '' },
  navigator: { clipboard: { writeText: async () => undefined } },
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
});
afterAll(() => {
  vi.unstubAllGlobals();
});

vi.mock('@tanstack/react-router', async (importOriginal) => {
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to, params, search, ...props }: Record<string, unknown>) => {
      const slug = typeof (params as { slug?: unknown } | undefined)?.slug === 'string'
        ? (params as { slug: string }).slug
        : 'demo';
      const note = typeof (search as { note?: unknown } | undefined)?.note === 'string'
        ? `?note=${(search as { note: string }).note}`
        : '';
      const href = `${String(to ?? '#').replace('$slug', slug)}${note}`;
      return createElement('a', { href, ...props }, children as never);
    },
  };
});

vi.mock('@ludy/ui/components/dialog', () => {
  const wrap =
    (tag: string) =>
    ({ children, ...rest }: { children?: ReactNode | undefined } & Record<string, unknown>) =>
      createElement(
        tag,
        typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : null,
        children,
      );
  return {
    Dialog: ({ children, open }: { children?: ReactNode | undefined; open?: boolean | undefined }) =>
      open === false ? null : createElement('div', null, children),
    DialogClose: wrap('button'),
    DialogContent: wrap('div'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
    DialogTrigger: wrap('div'),
  };
});

vi.mock('@ludy/ui/components/sheet', () => {
  const wrap =
    (tag: string) =>
    ({ children, ...rest }: { children?: ReactNode | undefined } & Record<string, unknown>) =>
      createElement(
        tag,
        typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : null,
        children,
      );
  return {
    Sheet: ({ children, open }: { children?: ReactNode | undefined; open?: boolean | undefined }) =>
      open === false ? null : createElement('div', null, children),
    SheetBody: wrap('div'),
    SheetClose: wrap('button'),
    SheetContent: wrap('div'),
    SheetDescription: wrap('p'),
    SheetFooter: wrap('div'),
    SheetHeader: wrap('div'),
    SheetTitle: wrap('h2'),
    SheetTrigger: wrap('div'),
  };
});

vi.mock('@ludy/ui/components/tabs', () => {
  return {
    Tabs: ({ children }: { children?: ReactNode | undefined }) => createElement('div', null, children),
    TabsList: ({ children }: { children?: ReactNode | undefined }) =>
      createElement('div', { role: 'tablist' }, children),
    TabsTrigger: ({ children, ...rest }: { children?: ReactNode | undefined } & Record<string, unknown>) =>
      createElement(
        'button',
        typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : null,
        children,
      ),
    TabsContent: ({ children }: { children?: ReactNode | undefined }) => createElement('div', null, children),
  };
});

vi.mock('../src/lib/api.ts', () => {
  const proxy = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get(_target, prop: string) {
        if (prop === 'queryOptions') {
          return ({ input }: { input?: unknown } = {}) => ({
            queryKey: ['orpc', ...path, input ?? {}],
            queryFn: async () => undefined,
          });
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => opts;
        }
        if (prop === 'key') {
          return () => ['orpc', ...path];
        }
        return proxy([...path, prop]);
      },
      apply() {
        return Promise.resolve(undefined);
      },
    });
  return {
    client: proxy([]),
    orpc: proxy([]),
    queryClient: new QueryClient(),
    errorMessage: (e: unknown) => String(e ?? 'error'),
  };
});

const {
  HandoverPackPrintDialog,
  ProjectHandoverPackDrawer,
  applyTitleToClientSummaryMd,
  computeClientHandoverDraftState,
  defaultHandoverPackTitle,
  extractHandoverPackTitle,
  resolveHandoverBilledTotal,
  summarizeHandoverMilestones,
} = await import('../src/components/projects/project-handover-pack-drawer.tsx');
const { isPortalHandoverUpdate } = await import('../src/lib/project-portal.ts');
const { PublicPortalView } = await import('../src/routes/portal.$token.tsx');

const PROJECT_1 = '00000000-0000-4000-8000-000000000011';
const PACK_1 = '00000000-0000-4000-8000-000000000601';
const LINK_1 = '00000000-0000-4000-8000-000000000101';
const NOTE_1 = '00000000-0000-4000-8000-000000000701';
const MS_1 = '00000000-0000-4000-8000-000000000801';
const PTASK_1 = '00000000-0000-4000-8000-000000000301';
const TASK_1 = '00000000-0000-4000-8000-000000000201';
const UPDATE_HANDOVER = '00000000-0000-4000-8000-000000000411';
const UPDATE_STATUS = '00000000-0000-4000-8000-000000000412';

function renderWithIntl(locale: 'vi' | 'en', node: React.ReactElement): string {
  const qc = new QueryClient();
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function makePack(overrides: Partial<ProjectHandoverPack> = {}): ProjectHandoverPack {
  return {
    id: PACK_1,
    projectId: PROJECT_1,
    kind: 'completion',
    status: 'draft',
    snapshot: {
      generatedAt: '2026-12-19T06:00:00.000Z',
      kind: 'completion',
      project: {
        id: PROJECT_1,
        name: 'Website Ludy Q4',
        status: 'active',
        billingMode: 'fixed_fee',
        startOn: '2026-11-01',
        targetOn: '2026-12-20',
      },
      hours: {
        totalLoggedHours: '42.50',
        billableHours: '38.00',
        nonBillableHours: '4.50',
        budgetHours: '50.00',
        hoursRemaining: '12.00',
        hoursUtilizationPct: '76.00',
      },
      budget: {
        currency: 'VND',
        budgetAmount: '120000000',
        spentBillableAmount: '95000000',
        invoicedAmount: '110000000',
        remainingBudgetAmount: '25000000',
      },
      retainer: null,
      milestones: [
        {
          id: MS_1,
          name: 'Cột mốc 1: Giao diện chính',
          status: 'completed',
          dueOn: '2026-12-10',
          taskCount: 5,
          doneTaskCount: 5,
          acceptedAt: '2026-12-11T08:00:00.000Z',
          acceptanceCertificateCode: 'ESIGN-2026-0099',
          acceptanceEnvelopeId: null,
        },
      ],
      portal: {
        activeLinkId: LINK_1,
        activeLinkLabel: 'Cổng khách hàng Q4',
        deliverableCount: 2,
        approvalRequiredCount: 2,
        approvedDeliverableCount: 2,
        changesRequestedCount: 0,
        deliverables: [
          {
            portalTaskId: PTASK_1,
            taskId: TASK_1,
            title: 'Trang chủ & Bảng giá',
            taskStatus: 'done',
            approvalRequired: true,
            latestVerdict: 'approved',
          },
        ],
      },
      internalMargin: {
        currency: 'VND',
        defaultHourlyCostRate: '500000',
        budgetAmount: '120000000',
        laborMinutesTotal: 2550,
        laborHoursTotal: '42.50',
        laborCostAmount: '21250000',
        expenseTotalAmount: '3750000',
        billableExpenseAmount: '0',
        unbilledExpenseAmount: '3750000',
        expenseCount: 2,
        totalActualCostAmount: '25000000',
        grossMarginAmount: '95000000',
        grossMarginPct: '79.17',
        costBurnPct: '20.83',
        costAlertTier: 'none',
        marginStatus: 'healthy',
        weeklyBurnRateAmount: '6250000',
        estimatedRunwayWeeks: '15.20',
        hasCostData: true,
      },
    },
    clientSummaryMd:
      '# Gói bàn giao hoàn tất - Website Ludy Q4\n\n## Kết quả\n- Hoàn thành toàn bộ giao diện và kiểm thử responsive.',
    retroWhatWentWell: 'SECRET_RETRO_WELL: Phối hợp nội bộ tốt.',
    retroWhatToImprove: 'SECRET_RETRO_IMPROVE: Chốt phạm vi sớm hơn.',
    retroActionItems: [
      {
        title: 'SECRET_ACTION_SOP: Chuẩn hóa checklist nghiệm thu',
        owner: 'Lan PM',
        dueOn: '2027-01-10',
        createSop: true,
      },
    ],
    savedWikiNoteId: NOTE_1,
    portalUpdateId: null,
    approvedBy: null,
    approvedByName: null,
    approvedAt: null,
    createdBy: null,
    createdByName: null,
    createdAt: '2026-12-19T06:00:00.000Z',
    updatedAt: '2026-12-19T06:00:00.000Z',
    ...overrides,
  };
}

const LIVE_PORTAL_LINK: ProjectPortalLinkItem = {
  id: LINK_1,
  projectId: PROJECT_1,
  label: 'Cổng khách hàng Q4',
  state: 'live',
  expiresAt: '2027-01-31T00:00:00.000Z',
  revokedAt: null,
  showDueDate: true,
  allowClientFeedback: true,
  allowedEmails: [],
  brand: null,
  wikiNotebookId: null,
  showPaymentStrip: false,
  paymentBankAccountId: null,
  showRetainerStatement: false,
  allowHandoverCsat: false,
  createdBy: '00000000-0000-4000-8000-000000000001',
  createdByName: 'Lan PM',
  canManage: true,
  approvalSummary: {
    total: 2,
    approved: 2,
    changesRequested: 0,
    pending: 0,
  },
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-19T06:00:00.000Z',
  tasks: [],
  updates: [],
  feedback: [],
};

describe('Wave 31C Slice 2: Handover Pack helpers & UI (#10194)', () => {
  it('computes titles, milestones, exact decimal billed total, and portal handover detection', () => {
    const pack = makePack();
    expect(defaultHandoverPackTitle('completion', 'Website Ludy Q4', 'vi')).toBe(
      'Gói bàn giao hoàn tất - Website Ludy Q4',
    );
    expect(defaultHandoverPackTitle('retainer_end', 'Website Ludy Q4', 'vi')).toBe(
      'Bàn giao chu kỳ định kỳ - Website Ludy Q4',
    );
    expect(defaultHandoverPackTitle('retainer_end', 'Website Ludy Q4', 'en')).toBe(
      'Retainer Cycle Handover - Website Ludy Q4',
    );
    expect(extractHandoverPackTitle(pack, 'Fallback', 'vi')).toBe('Gói bàn giao hoàn tất - Website Ludy Q4');
    expect(applyTitleToClientSummaryMd(pack.clientSummaryMd, 'Bàn giao giai đoạn 1')).toContain(
      '# Bàn giao giai đoạn 1\n\n## Kết quả',
    );
    expect(applyTitleToClientSummaryMd('Nội dung ngắn', 'Bàn giao mới')).toBe('# Bàn giao mới\n\nNội dung ngắn');

    // Clearing the title input alone must not trap the pack in a permanently dirty state.
    const savedTitle = extractHandoverPackTitle(pack, 'Fallback', 'vi');
    expect(computeClientHandoverDraftState(pack.clientSummaryMd, savedTitle, '   ', pack.clientSummaryMd)).toEqual({
      effectiveSummaryForSave: pack.clientSummaryMd,
      isDirty: false,
    });
    expect(
      computeClientHandoverDraftState(pack.clientSummaryMd, savedTitle, 'Tiêu đề mới', pack.clientSummaryMd).isDirty,
    ).toBe(true);

    expect(summarizeHandoverMilestones(pack.snapshot)).toEqual({ completed: 1, signed: 1, total: 1 });
    expect(resolveHandoverBilledTotal(pack.snapshot.budget)).toEqual({
      amount: '110000000',
      currency: 'VND',
      source: 'invoiced',
    });
    expect(
      resolveHandoverBilledTotal({
        currency: 'VND',
        budgetAmount: '100000000',
        spentBillableAmount: '45000000',
        invoicedAmount: '0.00',
        remainingBudgetAmount: '55000000',
      }),
    ).toEqual({
      amount: '45000000',
      currency: 'VND',
      source: 'billable',
    });

    expect(
      isPortalHandoverUpdate({
        title: 'Gói bàn giao hoàn tất - Website Ludy Q4',
        bodyMd: 'Nội dung',
      }),
    ).toBe(true);
    expect(
      isPortalHandoverUpdate({
        title: 'Retainer Cycle Handover - Website Ludy Q4',
        bodyMd: 'Monthly retainer summary.',
      }),
    ).toBe(true);
    expect(
      isPortalHandoverUpdate({
        title: 'Week 2 Progress',
        bodyMd: '1 deliverable in progress.',
      }),
    ).toBe(false);
  });

  it('renders nothing when drawer is closed (lazy-mount zero-query guard)', () => {
    const html = renderWithIntl(
      'vi',
      <ProjectHandoverPackDrawer
        open={false}
        onOpenChange={() => undefined}
        slug="demo-org"
        project={{
          id: PROJECT_1,
          name: 'Website Ludy Q4',
          status: 'active',
          visibility: 'org',
          canWrite: true,
          canManage: true,
        }}
      />,
    );
    expect(html).toBe('');
  });

  it('renders manager view with client-safe metrics, publish guard, internalMargin KPI, Wiki link, and Slice 3 @Vy slots', () => {
    const pack = makePack();
    const listData: ProjectHandoverPackListResult = {
      projectId: PROJECT_1,
      canManage: true,
      packs: [pack],
    };
    const html = renderWithIntl(
      'vi',
      <ProjectHandoverPackDrawer
        open={true}
        onOpenChange={() => undefined}
        slug="demo-org"
        project={{
          id: PROJECT_1,
          name: 'Website Ludy Q4',
          status: 'active',
          visibility: 'org',
          canWrite: true,
          canManage: true,
        }}
        initialListData={listData}
        initialPortalLinks={[LIVE_PORTAL_LINK]}
        notesEnabled={true}
        clientVySlot={(ctx) => <div data-testid="slice3-client-vy-slot">vy-client-{ctx.pack.id}</div>}
        retroVySlot={(ctx) => <div data-testid="slice3-retro-vy-slot">vy-retro-{ctx.pack.id}</div>}
      />,
    );

    expect(html).toContain('project-handover-pack-drawer');
    expect(html).toContain('handover-client-metrics');
    expect(html).toContain('110.000.000 VND');
    expect(html).toContain('42,5 giờ');
    expect(html).toContain('handover-approve-btn');
    expect(html).toContain('handover-publish-portal-btn');
    expect(html).toContain('handover-publish-disabled-reason');
    expect(html).toContain('handover-internal-margin-card');
    expect(html).toContain('25.000.000 VND');
    expect(html).toContain('95.000.000 VND');
    expect(html).toContain('handover-saved-wiki-link');
    expect(html).toContain(`/demo-org/notes?note=${NOTE_1}`);
    expect(html).toContain(`vy-client-${PACK_1}`);
    expect(html).toContain(`vy-retro-${PACK_1}`);
  });

  it('hides internalMargin for non-managers and handles masked null savedWikiNoteId without leaking IDs', () => {
    const pack = makePack({
      savedWikiNoteId: null,
      snapshot: {
        ...makePack().snapshot,
        internalMargin: null,
      },
    });
    const listData: ProjectHandoverPackListResult = {
      projectId: PROJECT_1,
      canManage: false,
      packs: [pack],
    };
    const html = renderWithIntl(
      'vi',
      <ProjectHandoverPackDrawer
        open={true}
        onOpenChange={() => undefined}
        slug="demo-org"
        project={{
          id: PROJECT_1,
          name: 'Website Ludy Q4',
          status: 'active',
          visibility: 'private',
          canWrite: true,
          canManage: false,
        }}
        initialListData={listData}
        initialPortalLinks={[]}
        notesEnabled={true}
      />,
    );

    expect(html).not.toContain('handover-internal-margin-card');
    expect(html).not.toContain('handover-approve-btn');
    expect(html).not.toContain('handover-publish-portal-btn');
    expect(html).not.toContain('handover-saved-wiki-link');
    expect(html).not.toContain(NOTE_1);
    expect(html).toContain('handover-saved-wiki-unavailable');
    expect(html).toContain('handover-print-pdf-btn');
    // Default Wave 31C Slice 3 @Vy bars mount cleanly when custom slot overrides are omitted:
    expect(html).toContain('project-handover-vy-bar-client');
    expect(html).toContain('project-handover-vy-bar-retro');
  });

  it('renders HandoverPackPrintDialog strictly client-safe with ZERO internal margin, cost, or retro text', () => {
    const pack = makePack({ status: 'approved' });
    const html = renderWithIntl(
      'vi',
      <HandoverPackPrintDialog
        open={true}
        onOpenChange={() => undefined}
        packTitle="Gói bàn giao hoàn tất - Website Ludy Q4"
        projectName="Website Ludy Q4"
        kind={pack.kind}
        status={pack.status}
        createdAt={pack.createdAt}
        approvedAt="2026-12-19T07:00:00.000Z"
        clientSummaryMd={pack.clientSummaryMd}
        hours={pack.snapshot.hours}
        budget={pack.snapshot.budget}
        retainer={pack.snapshot.retainer}
        milestones={pack.snapshot.milestones}
        portal={pack.snapshot.portal}
      />,
    );

    expect(html).toContain('handover-pack-print-sheet');
    expect(html).toContain('Gói bàn giao hoàn tất - Website Ludy Q4');
    expect(html).toContain('ESIGN-2026-0099');
    expect(html).toContain('Trang chủ &amp; Bảng giá');
    expect(html).toContain('110.000.000 VND');
    // Strictly zero internal retrospective or margin leakage:
    expect(html).not.toContain('SECRET_RETRO_WELL');
    expect(html).not.toContain('SECRET_RETRO_IMPROVE');
    expect(html).not.toContain('SECRET_ACTION_SOP');
    expect(html).not.toContain('21.250.000');
    expect(html).not.toContain('25.000.000');
    expect(html).not.toContain('handover-internal-margin-card');
  });

  it('renders highlighted Handover section on PublicPortalView separately from status updates with XSS safety', () => {
    const openState: PublicPortalState = {
      kind: 'ok',
      view: {
        requiresEmailOtp: false,
        org: 'Studio Sáng Tạo',
        brand: null,
        portalLabel: 'Cổng bàn giao Q4',
        expiresAt: '2027-01-31T00:00:00.000Z',
        showDueDate: true,
        allowClientFeedback: false,
        tasks: [],
        updates: [
          {
            id: UPDATE_HANDOVER,
            title: 'Gói bàn giao hoàn tất - Website Ludy Q4',
            bodyMd: '# Gói bàn giao hoàn tất\n- **Hoàn thành** 100% hạng mục <script>alert(1)</script>',
            aiAssisted: false,
            publishedAt: '2026-12-19T08:00:00.000Z',
          },
          {
            id: UPDATE_STATUS,
            title: 'Cập nhật tiến độ tuần 2',
            bodyMd: 'Đang kiểm thử giao diện.',
            aiAssisted: false,
            publishedAt: '2026-12-12T08:00:00.000Z',
          },
        ],
        feedback: [],
      },
    };

    const html = renderWithIntl('vi', <PublicPortalView state={openState} token={'A'.repeat(43)} />);
    expect(html).toContain('client-portal-handover-section');
    expect(html).toContain(`portal-public-handover-${UPDATE_HANDOVER}`);
    expect(html).toContain('Bàn giao chính thức');
    expect(html).toContain('<strong class="font-semibold text-foreground">Hoàn thành</strong>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('client-portal-updates-section');
    expect(html).toContain(`portal-public-update-${UPDATE_STATUS}`);
  });
});
