// SPDX-License-Identifier: AGPL-3.0-only
// Wave 28A Slice 2 (#9733, Refs #9731): UI unit & SSR tests for:
//   - Milestone-scoped Acceptance PDF (milestone name, billable value/currency, deliverables)
//   - Milestone-scoped ProjectAcceptanceSignHandoff (calls linkAcceptanceEnvelope & preserves milestoneId)
//   - Lazy-mounted MilestoneBillingDrawer (null when closed, Sign OFF / private-project button hidden,
//     pending proposal Approve/Reject card, Finance draft & Payment Collection live badges, sales-invoices link)
//   - i18n command labels & error code parity (vi + en, zero em dashes).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ProjectMilestone, ProjectMilestoneLiveBillingStatusResult } from '@ludy/kernel-contract';
import { TooltipProvider } from '@ludy/ui/components/tooltip';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { KERNEL_ERROR_CODES } from '../src/lib/kernel-errors.ts';
import { buildProjectAcceptancePdfBytes } from '../src/lib/project-acceptance-pdf.ts';

const queryClientState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children, ...rest }: { to: string; children?: ReactNode; [key: string]: unknown }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
  useNavigate: () => vi.fn(),
  useParams: () => ({ slug: 'demo-org' }),
}));

vi.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <div>{children}</div> : null),
  SheetContent: ({ children, closeLabel: _closeLabel, ...rest }: { children?: ReactNode; closeLabel?: string; [key: string]: unknown }) => (
    <div role="dialog" {...rest}>
      {children}
    </div>
  ),
  SheetHeader: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => <div {...rest}>{children}</div>,
  SheetTitle: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => <h2 {...rest}>{children}</h2>,
  SheetDescription: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => <p {...rest}>{children}</p>,
  SheetBody: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => <div {...rest}>{children}</div>,
  SheetFooter: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => <div {...rest}>{children}</div>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  queryClientState.current = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => ({
            queryKey: [...path, args?.input ?? {}],
            queryFn: () => Promise.resolve({}),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'call') return () => Promise.resolve({});
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: queryClientState.current,
    errorMessage: String,
    getCurrentOrg: () => 'demo-org',
    client: undefined,
    clientForOrg: undefined,
    uploadFiles: undefined,
    fetchFile: undefined,
  };
});

const { MilestoneBillingDrawer } = await import('../src/components/projects/milestone-billing-drawer.tsx');
const { completedTasksOfBoard, performProjectAcceptanceSignHandoff } = await import(
  '../src/components/project-acceptance-sign-handoff.tsx'
);

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={queryClientState.current}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      <TooltipProvider>{node}</TooltipProvider>
    </IntlProvider>
  </QueryClientProvider>
);

const baseMilestone: ProjectMilestone = {
  id: '00000000-0000-4000-8000-000000000101',
  projectId: '00000000-0000-4000-8000-000000000001',
  name: 'Giai đoạn 1: Nghiệm thu giao diện',
  description: null,
  targetOn: '2026-12-30',
  status: 'completed',
  sortKey: 'a0',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-10T00:00:00.000Z',
  taskCount: 3,
  doneTaskCount: 3,
  billableAmount: '25000000.0000',
  billingCurrency: 'VND',
  billingStatus: 'ready_for_acceptance',
  billingDueOn: '2026-12-31',
  acceptanceEnvelopeId: null,
  acceptanceCertificateCode: null,
  acceptedAt: null,
  billingProposalId: null,
  financeDraftId: null,
  paymentIntentId: null,
  invoiceRef: null,
  billedAmount: null,
  billedAt: null,
  collectedAmount: null,
  collectedAt: null,
};

describe('Wave 28A Slice 2 UI: Acceptance PDF, milestone eSign link & MilestoneBillingDrawer (#9733)', () => {
  beforeEach(() => {
    queryClientState.current.clear();
  });

  it('includes milestone name and billable value in the generated Acceptance PDF bytes', () => {
    const bytes = buildProjectAcceptancePdfBytes({
      projectName: 'Dự án Website Minh Anh',
      providerName: 'Công ty Ludy Agency',
      recipientName: 'Nguyễn Minh Anh',
      acceptanceDate: '2026-12-18',
      deliverables: ['Hoàn thiện trang chủ', 'Tối ưu di động'],
      milestoneName: 'Giai đoạn 1: Thiết kế',
      billableAmount: '25,000,000',
      billingCurrency: 'VND',
    });
    const text = new TextDecoder('latin1').decode(bytes);
    expect(text).toContain('%PDF-1.4');
    expect(text).toContain('Cot moc nghiem thu / Milestone: Giai doan 1: Thiet ke');
    expect(text).toContain('Gia tri nghiem thu / Billable value: 25,000,000 VND');
    expect(text).toContain('{{signature, r1}}');
  });

  it('links the created eSign envelope to the milestone during milestone-scoped handoff', async () => {
    const linkAcceptanceEnvelope = vi.fn().mockResolvedValue({});
    const createEnvelope = vi.fn().mockResolvedValue({ envelopeId: '00000000-0000-4000-8000-000000000555' });
    const addSigner = vi.fn().mockResolvedValue({});
    const navigate = vi.fn();

    const envelopeId = await performProjectAcceptanceSignHandoff({
      project: { id: baseMilestone.projectId, name: 'Website Minh Anh', status: 'active' },
      milestone: {
        id: baseMilestone.id,
        name: baseMilestone.name,
        billableAmount: baseMilestone.billableAmount,
        billingCurrency: baseMilestone.billingCurrency,
      },
      slug: 'demo-org',
      acceptanceDate: '2026-12-18',
      providerName: 'Ludy Studio',
      recipientName: 'Trần Khách Hàng',
      deliveryMode: 'link',
      deliverables: ['Trang chủ hoàn thiện'],
      envelopeTitle: 'Nghiệm thu GĐ1',
      signerRoleLabel: 'Khách hàng',
      navigate,
      uploadPdf: vi.fn().mockResolvedValue({ fileId: '00000000-0000-4000-8000-000000000999' }),
      rpcClient: {
        sign: {
          envelope: { create: createEnvelope },
          signer: { add: addSigner },
        },
        projects: {
          milestones: { linkAcceptanceEnvelope },
        },
      } as never,
    });

    expect(envelopeId).toBe('00000000-0000-4000-8000-000000000555');
    expect(createEnvelope).toHaveBeenCalledTimes(1);
    expect(addSigner).toHaveBeenCalledTimes(1);
    expect(linkAcceptanceEnvelope).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: baseMilestone.projectId,
        milestoneId: baseMilestone.id,
        envelopeId: '00000000-0000-4000-8000-000000000555',
      }),
    );
    expect(navigate).toHaveBeenCalledWith({
      to: '/$slug/sign/envelopes/$id',
      params: { slug: 'demo-org', id: '00000000-0000-4000-8000-000000000555' },
    });
  });

  it('preserves milestoneId in completedTasksOfBoard for milestone-scoped deliverables', () => {
    const done = completedTasksOfBoard([
      { id: 't1', title: 'Task A', status: 'done', tainted: false, milestoneId: baseMilestone.id },
      { id: 't2', title: 'Task B', status: 'done', tainted: false, milestoneId: 'other-ms' },
      { id: 't3', title: 'Task C', status: 'in_progress', tainted: false, milestoneId: baseMilestone.id },
    ]);
    expect(done).toEqual([
      { id: 't1', title: 'Task A', tainted: false, milestoneId: baseMilestone.id },
      { id: 't2', title: 'Task B', tainted: false, milestoneId: 'other-ms' },
    ]);
  });

  it('is strictly lazy-mounted (renders empty markup when closed)', () => {
    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <MilestoneBillingDrawer
          open={false}
          onOpenChange={vi.fn()}
          project={{ id: baseMilestone.projectId, name: 'Demo', status: 'active', visibility: 'org' }}
          slug="demo-org"
          milestone={baseMilestone}
          completedTasks={[]}
          canManage={true}
          signEnabled={true}
          financeEnabled={true}
        />,
      ),
    );
    expect(html).toBe('');
  });

  it('hides the 1-click eSign acceptance button when sign is OFF or project is private', () => {
    const liveSignOff: ProjectMilestoneLiveBillingStatusResult = {
      projectId: baseMilestone.projectId,
      signEnabled: false,
      financeEnabled: true,
      items: [],
    };
    const htmlSignOff = renderToStaticMarkup(
      wrap(
        'vi',
        <MilestoneBillingDrawer
          open={true}
          onOpenChange={vi.fn()}
          project={{ id: baseMilestone.projectId, name: 'Demo', status: 'active', visibility: 'org' }}
          slug="demo-org"
          milestone={baseMilestone}
          completedTasks={[]}
          canManage={true}
          signEnabled={false}
          financeEnabled={true}
          initialLiveStatus={liveSignOff}
        />,
      ),
    );
    expect(htmlSignOff).not.toContain('milestone-drawer-create-acceptance-btn');
    expect(htmlSignOff).toContain('milestone-drawer-sign-off-note');

    const htmlPrivate = renderToStaticMarkup(
      wrap(
        'vi',
        <MilestoneBillingDrawer
          open={true}
          onOpenChange={vi.fn()}
          project={{ id: baseMilestone.projectId, name: 'Private', status: 'active', visibility: 'private' }}
          slug="demo-org"
          milestone={baseMilestone}
          completedTasks={[]}
          canManage={true}
          signEnabled={true}
          financeEnabled={true}
          initialLiveStatus={{ projectId: baseMilestone.projectId, signEnabled: true, financeEnabled: true, items: [] }}
        />,
      ),
    );
    expect(htmlPrivate).not.toContain('milestone-drawer-create-acceptance-btn');
    expect(htmlPrivate).toContain('milestone-drawer-private-note');
  });

  it('renders pending proposal Approve/Reject card, live eSign/Finance/Collection badges, and sales-invoices link', () => {
    const proposalMs: ProjectMilestone = {
      ...baseMilestone,
      billingStatus: 'invoice_proposed',
      acceptanceEnvelopeId: '00000000-0000-4000-8000-000000000202',
      acceptanceCertificateCode: 'CERT-2026-88',
      billingProposalId: '00000000-0000-4000-8000-000000000303',
    };
    const livePending: ProjectMilestoneLiveBillingStatusResult = {
      projectId: baseMilestone.projectId,
      signEnabled: true,
      financeEnabled: true,
      items: [
        {
          milestoneId: proposalMs.id,
          acceptanceEnvelopeId: proposalMs.acceptanceEnvelopeId ?? null,
          signStatus: 'completed',
          signSealStatus: 'sealed',
          signCertificateCode: 'CERT-2026-88',
          financeDraftId: null,
          financeDraftState: null,
          financeDraftTotal: null,
          financeDraftInvoiceNumber: null,
          paymentIntentId: null,
          paymentIntentStatus: null,
          paymentIntentAmount: null,
          paymentIntentPaidAmount: null,
          pendingProposalId: proposalMs.billingProposalId ?? null,
          pendingProposalPayload: { vatRate: '8%', createPaymentIntent: true, invoiceRef: 'HD-2026-088' },
        },
      ],
    };

    const htmlPending = renderToStaticMarkup(
      wrap(
        'vi',
        <MilestoneBillingDrawer
          open={true}
          onOpenChange={vi.fn()}
          project={{ id: baseMilestone.projectId, name: 'Demo', status: 'active', visibility: 'org' }}
          slug="demo-org"
          milestone={proposalMs}
          completedTasks={[]}
          canManage={true}
          signEnabled={true}
          financeEnabled={true}
          initialLiveStatus={livePending}
        />,
      ),
    );
    expect(htmlPending).toContain('milestone-drawer-pending-proposal-card');
    expect(htmlPending).toContain('milestone-drawer-approve-proposal-btn');
    expect(htmlPending).toContain('milestone-drawer-reject-proposal-btn');
    expect(htmlPending).toContain('CERT-2026-88');
    expect(htmlPending).toContain('HD-2026-088');

    const invoicedMs: ProjectMilestone = {
      ...baseMilestone,
      billingStatus: 'partially_collected',
      financeDraftId: '00000000-0000-4000-8000-000000000404',
      paymentIntentId: '00000000-0000-4000-8000-000000000505',
      billedAmount: '27000000.0000',
      collectedAmount: '10000000.0000',
    };
    const liveInvoiced: ProjectMilestoneLiveBillingStatusResult = {
      projectId: baseMilestone.projectId,
      signEnabled: true,
      financeEnabled: true,
      items: [
        {
          milestoneId: invoicedMs.id,
          acceptanceEnvelopeId: null,
          signStatus: null,
          signSealStatus: null,
          signCertificateCode: null,
          financeDraftId: invoicedMs.financeDraftId ?? null,
          financeDraftState: 'draft',
          financeDraftTotal: '27000000',
          financeDraftInvoiceNumber: null,
          paymentIntentId: invoicedMs.paymentIntentId ?? null,
          paymentIntentStatus: 'partial',
          paymentIntentAmount: '27000000.0000',
          paymentIntentPaidAmount: '10000000.0000',
          pendingProposalId: null,
          pendingProposalPayload: null,
        },
      ],
    };

    const htmlInvoiced = renderToStaticMarkup(
      wrap(
        'vi',
        <MilestoneBillingDrawer
          open={true}
          onOpenChange={vi.fn()}
          project={{ id: baseMilestone.projectId, name: 'Demo', status: 'active', visibility: 'org' }}
          slug="demo-org"
          milestone={invoicedMs}
          completedTasks={[]}
          canManage={true}
          signEnabled={true}
          financeEnabled={true}
          initialLiveStatus={liveInvoiced}
        />,
      ),
    );
    expect(htmlInvoiced).toContain('milestone-drawer-finance-badge');
    expect(htmlInvoiced).toContain('milestone-drawer-collection-badge');
    expect(htmlInvoiced).toContain('milestone-drawer-open-sales-invoices');
    expect(htmlInvoiced).toContain('/$slug/sales-invoices');
  });

  it('gates 8% expiry warnings on Finance ON, VND, and non-global orgs (#14183)', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-31T17:00:00Z')); // 2027-01-01 00:00:00 VN

      const makePendingLive = (financeEnabled: boolean): ProjectMilestoneLiveBillingStatusResult => ({
        projectId: baseMilestone.projectId,
        signEnabled: true,
        financeEnabled,
        items: [
          {
            milestoneId: baseMilestone.id,
            acceptanceEnvelopeId: null,
            signStatus: null,
            signSealStatus: null,
            signCertificateCode: null,
            financeDraftId: null,
            financeDraftState: null,
            financeDraftTotal: null,
            financeDraftInvoiceNumber: null,
            paymentIntentId: null,
            paymentIntentStatus: null,
            paymentIntentAmount: null,
            paymentIntentPaidAmount: null,
            pendingProposalId: '00000000-0000-4000-8000-000000000777',
            pendingProposalPayload: { vatRate: '8%' },
          },
        ],
      });

      const renderDrawer = (
        ms: ProjectMilestone,
        financeEnabled: boolean,
        localizationPack?: 'vn' | 'global',
        hasPending = true,
      ) => {
        if (localizationPack) {
          queryClientState.current.setQueryData(['org', 'get', {}], {
            slug: 'demo-org',
            localizationPack,
          });
        } else {
          queryClientState.current.removeQueries({ queryKey: ['org', 'get', {}] });
        }
        const liveStatus: ProjectMilestoneLiveBillingStatusResult = hasPending
          ? makePendingLive(financeEnabled)
          : {
              projectId: baseMilestone.projectId,
              signEnabled: true,
              financeEnabled,
              items: [],
            };
        return renderToStaticMarkup(
          wrap(
            'vi',
            <MilestoneBillingDrawer
              open={true}
              onOpenChange={vi.fn()}
              project={{ id: baseMilestone.projectId, name: 'Demo', status: 'active', visibility: 'org' }}
              slug="demo-org"
              milestone={ms}
              completedTasks={[]}
              canManage={true}
              signEnabled={true}
              financeEnabled={financeEnabled}
              initialLiveStatus={liveStatus}
            />,
          ),
        );
      };

      const vndMs: ProjectMilestone = {
        ...baseMilestone,
        billingStatus: 'invoice_proposed',
        billingCurrency: 'VND',
      };
      const usdMs: ProjectMilestone = {
        ...baseMilestone,
        billingStatus: 'invoice_proposed',
        billingCurrency: 'USD',
      };

      // VN org, VND, Finance ON -> warning rendered, new proposal hides 8%.
      expect(renderDrawer(vndMs, true, 'vn')).toContain('milestone-drawer-pending-vat-warning');
      expect(
        renderDrawer(
          { ...baseMilestone, billingStatus: 'none', billingCurrency: 'VND' },
          true,
          'vn',
          false,
        ),
      ).not.toContain('value="8%"');
      // VN org, USD, Finance ON -> no warning because Finance draft is skipped for non-VND.
      expect(renderDrawer(usdMs, true, 'vn')).not.toContain('milestone-drawer-pending-vat-warning');
      // VN org, VND, Finance OFF -> no warning because Finance draft is skipped when Finance is OFF.
      expect(renderDrawer(vndMs, false, 'vn')).not.toContain('milestone-drawer-pending-vat-warning');
      // Global org, VND, Finance ON -> no warning and 8% option stays selectable.
      const globalHtml = renderDrawer(
        { ...baseMilestone, billingStatus: 'none', billingCurrency: 'VND' },
        true,
        'global',
        false,
      );
      expect(globalHtml).not.toContain('milestone-drawer-pending-vat-warning');
      expect(globalHtml).toContain('value="8%"');
      expect(renderDrawer(vndMs, true, 'global')).not.toContain('milestone-drawer-pending-vat-warning');
    } finally {
      queryClientState.current.removeQueries({ queryKey: ['org', 'get', {}] });
      vi.useRealTimers();
    }
  });

  it('registers all Wave 28A Slice 2 command labels and error codes in vi and en without em dashes', () => {
    expect(KERNEL_ERROR_CODES).toContain('MILESTONE_ALREADY_INVOICED');
    expect(KERNEL_ERROR_CODES).toContain('MILESTONE_ACCEPTANCE_ENVELOPE_MISMATCH');

    const viMilestoneCmds = viMessages.commands.projects.milestone;
    const enMilestoneCmds = en.commands.projects.milestone;
    for (const key of [
      'link_acceptance_envelope',
      'live_billing_status',
      'request_billing_proposal',
      'sync_collection_from_event',
    ] as const) {
      expect(viMilestoneCmds[key]).toBeTruthy();
      expect(enMilestoneCmds[key]).toBeTruthy();
      expect(viMilestoneCmds[key]).not.toContain('\u2014');
      expect(enMilestoneCmds[key]).not.toContain('\u2014');
    }
  });
});
