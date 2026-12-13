// SPDX-License-Identifier: AGPL-3.0-only
// Wave 17B Slice 2 (Refs #8347, Refs #8338): Unit & SSR rendering tests for:
//   - parseSalesInvoiceHandoffSearch & buildSalesInvoiceTimeHandoffSearch sanitization
//   - buildDealProjectKickoffDefaults decimal.js prefill & DealProjectKickoffModal SSR rendering
//   - ProjectTimeTab unbilled summary, billed/unbilled badges, and draft-invoice button gating.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type {
  Deal,
  ProjectTemplateListResult,
  ProjectTemplateSummary,
  ProjectTimeInvoiceHandoffResult,
  ProjectTimeSummaryResult,
} from '@ludy/kernel-contract';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import {
  buildSalesInvoiceTimeHandoffSearch,
  parseSalesInvoiceHandoffSearch,
} from '../src/lib/project-acceptance-pdf.ts';

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  modules: ['projects', 'finance', 'crm'] as string[],
  timeSummary: null as ProjectTimeSummaryResult | null,
  templates: [
    {
      id: 'client-onboarding',
      source: 'builtin',
      builtinKey: 'client-onboarding',
      name: 'Triển khai khách hàng mới',
      description: 'Quy trình kickoff và bàn giao',
      status: 'active',
      tasks: [],
      taskCount: 6,
      canManage: false,
      createdAt: null,
      updatedAt: null,
    },
  ] as ProjectTemplateSummary[],
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: state.modules }),
}));

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  useParams: () => ({ slug: 'acme' }),
}));

vi.mock('@ludy/ui/components/dialog', () => {
  const pass = (tag: string) => (p: { children?: ReactNode; 'data-testid'?: string }) =>
    createElement(tag, p['data-testid'] ? { 'data-testid': p['data-testid'] } : null, p.children);
  return {
    Dialog: (p: { open?: boolean; children?: ReactNode }) => (p.open ? createElement('div', null, p.children) : null),
    DialogContent: pass('div'),
    DialogHeader: pass('div'),
    DialogTitle: pass('h2'),
    DialogDescription: pass('p'),
    DialogFooter: pass('div'),
    DialogClose: pass('span'),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.queryClient = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => ({
            queryKey: [...path, args?.input ?? {}],
            queryFn: () => {
              const joined = path.join('.');
              if (joined === 'projects.timeSummary') return Promise.resolve(state.timeSummary);
              if (joined === 'projects.listTemplates') {
                const res: ProjectTemplateListResult = { templates: state.templates, canWrite: true };
                return Promise.resolve(res);
              }
              return Promise.resolve({});
            },
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: state.queryClient, errorMessage: String };
});

const { orpc } = await import('../src/lib/api.ts');
const { browserTimeZone } = await import('../src/lib/my-work.ts');
const { DealProjectKickoffModal, buildDealProjectKickoffDefaults } = await import(
  '../src/components/deal-project-kickoff-modal.tsx'
);
const { ProjectTimeTab } = await import('../src/components/project-time-panel.tsx');
const { ProjectTimeBillingHandoffDialog } = await import(
  '../src/components/projects/project-time-billing-handoff-dialog.tsx'
);

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={state.queryClient}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

const PARTY_ID = '01900000-0000-7000-8000-000000000501';
const PROJECT_ID = '01900000-0000-7000-8000-000000000601';

const sampleWonDeal: Deal = {
  id: '01900000-0000-7000-8000-000000000701',
  partyId: PARTY_ID,
  partyName: 'Công ty TNHH Sao Mai',
  title: 'Thiết kế hệ thống nhận diện thương hiệu',
  amount: '45000000.5',
  currency: 'VND',
  stageId: '01900000-0000-7000-8000-000000000702',
  stageKind: 'won',
  expectedClose: '2026-12-30',
  ownerUserId: null,
  lostReason: null,
  closedAt: '2026-12-01T08:00:00.000Z',
  version: 2,
  canDelete: true,
  followUp: null,
  partyDuplicateOf: null,
  referredByPartyId: null,
  referredByPartyName: null,
  referredByOrigin: 'ui',
  referralWonAt: null,
  createdAt: '2026-11-15T08:00:00.000Z',
  updatedAt: '2026-12-01T08:00:00.000Z',
  actorOrigin: 'ui',
  tainted: false,
};

beforeEach(() => {
  state.queryClient.clear();
  state.modules = ['projects', 'finance', 'crm'];
});

describe('parseSalesInvoiceHandoffSearch & buildSalesInvoiceTimeHandoffSearch (Refs #8347)', () => {
  it('sanitizes valid time handoff search params and normalizes partyId UUID', () => {
    const built = buildSalesInvoiceTimeHandoffSearch({
      description: '  Dịch vụ dự án:\u0007 Triển khai ERP  ',
      reference: 'TIME-01900000-20261212',
      quantity: '12.50',
      unit: 'giờ',
      unitPrice: '500000.00',
      partyId: PARTY_ID.toUpperCase(),
    });

    expect(built).toEqual({
      description: 'Dịch vụ dự án: Triển khai ERP',
      reference: 'TIME-01900000-20261212',
      quantity: '12.50',
      unit: 'giờ',
      unitPrice: '500000.00',
      partyId: PARTY_ID,
      sourceKind: 'projects_time',
    });
  });

  it('safely drops zero, negative, or malformed quantity, unitPrice, and partyId values', () => {
    const parsed = parseSalesInvoiceHandoffSearch({
      description: 'Valid line',
      quantity: '0.00',
      unit: 'x'.repeat(80),
      unitPrice: '-100',
      partyId: 'not-a-uuid',
    });

    expect(parsed.description).toBe('Valid line');
    expect(parsed.quantity).toBeUndefined();
    expect(parsed.unit).toBe('x'.repeat(50));
    expect(parsed.unitPrice).toBeUndefined();
    expect(parsed.partyId).toBeUndefined();

    const parsedAlphaQty = parseSalesInvoiceHandoffSearch({
      quantity: '1e5',
      unitPrice: '0',
      partyId: '01900000-0000-7000-8000-000000000501;DROP',
    });
    expect(parsedAlphaQty).toEqual({});
  });
});

describe('CRM Won Deal -> DealProjectKickoffModal prefill & rendering (Refs #8347)', () => {
  it('computes exact decimal.js defaults from a won deal and clears zero amounts', () => {
    expect(buildDealProjectKickoffDefaults(sampleWonDeal)).toEqual({
      name: 'Thiết kế hệ thống nhận diện thương hiệu',
      clientPartyId: PARTY_ID,
      clientPartyName: 'Công ty TNHH Sao Mai',
      billingMode: 'fixed_fee',
      budgetAmount: '45000000.50',
      budgetCurrency: 'VND',
    });

    const zeroDeal = buildDealProjectKickoffDefaults({
      ...sampleWonDeal,
      amount: '0',
    });
    expect(zeroDeal.budgetAmount).toBe('');
  });

  it('renders prefilled DealProjectKickoffModal with deal title, linked client, budget, and starter templates', () => {
    const templateList: ProjectTemplateListResult = { templates: state.templates, canWrite: true };
    state.queryClient.setQueryData(
      orpc.projects.listTemplates.queryOptions({ input: { language: 'vi' } }).queryKey,
      templateList,
    );

    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <DealProjectKickoffModal
          open
          onOpenChange={() => undefined}
          deal={sampleWonDeal}
          slug="acme"
        />,
      ),
    );

    expect(html).toContain('Khởi tạo Dự án từ cơ hội');
    expect(html).toContain('Thiết kế hệ thống nhận diện thương hiệu');
    expect(html).toContain('Công ty TNHH Sao Mai');
    expect(html).toContain('45000000.50');
    expect(html).toContain('Dự án trống (không dùng mẫu)');
    expect(html).toContain('Triển khai khách hàng mới');
  });
});

describe('ProjectTimeTab unbilled billing badges & draft invoice button (Refs #8347)', () => {
  it('displays unbilled totals, per-row billed/unbilled badges, unmark action, and draft invoice CTA for managers', () => {
    const summary: ProjectTimeSummaryResult = {
      projectId: PROJECT_ID,
      timeZone: 'Asia/Ho_Chi_Minh',
      canWrite: true,
      canManageProject: true,
      activeTimer: null,
      totals: {
        entryCount: 2,
        totalMinutes: 120,
        billableMinutes: 120,
        nonBillableMinutes: 0,
        totalHours: '2.00',
        billableHours: '2.00',
        nonBillableHours: '0.00',
        billableAmount: '1000000.00',
        unbilledBillableMinutes: 60,
        unbilledBillableAmount: '500000.00',
      },
      byTask: [],
      byMember: [],
      entries: [
        {
          id: '01900000-0000-7000-8000-000000000901',
          projectId: PROJECT_ID,
          taskId: null,
          taskTitle: null,
          userId: null,
          userDisplayName: 'Lan Anh',
          startedAt: '2026-11-21T08:00:00.000Z',
          endedAt: '2026-11-21T09:00:00.000Z',
          durationMinutes: 60,
          billable: true,
          hourlyRate: '500000.00',
          billableAmount: '500000.00',
          note: 'Giờ chưa lập HĐ',
          billedAt: null,
          invoiceRef: null,
          running: false,
          canManage: true,
          createdAt: '2026-11-21T08:00:00.000Z',
          updatedAt: '2026-11-21T09:00:00.000Z',
        },
        {
          id: '01900000-0000-7000-8000-000000000902',
          projectId: PROJECT_ID,
          taskId: null,
          taskTitle: null,
          userId: null,
          userDisplayName: 'Minh Khôi',
          startedAt: '2026-11-20T08:00:00.000Z',
          endedAt: '2026-11-20T09:00:00.000Z',
          durationMinutes: 60,
          billable: true,
          hourlyRate: '500000.00',
          billableAmount: '500000.00',
          note: 'Giờ đã lập HĐ',
          billedAt: '2026-11-21T10:00:00.000Z',
          invoiceRef: 'TIME-01900000-20261121',
          running: false,
          canManage: true,
          createdAt: '2026-11-20T08:00:00.000Z',
          updatedAt: '2026-11-21T10:00:00.000Z',
        },
      ],
      totalEntries: 2,
      hasMore: false,
    };

    state.timeSummary = summary;
    state.queryClient.setQueryData(
      orpc.projects.timeSummary.queryOptions({
        input: { projectId: PROJECT_ID, timeZone: browserTimeZone(), limit: 50, offset: 0 },
      }).queryKey,
      summary,
    );

    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectTimeTab
          slug="acme"
          projectId={PROJECT_ID}
          canWrite
          tasks={[]}
          members={[]}
        />,
      ),
    );

    expect(html).toContain('data-testid="project-time-create-invoice-draft"');
    expect(html).toContain('Lập hóa đơn nháp');
    expect(html).toContain('Chưa lập HĐ');
    expect(html).toContain('Đã lập HĐ · TIME-01900000-20261121');
    expect(html).toContain('Gỡ đánh dấu HĐ');
    expect(html).toContain('data-testid="project-time-unbilled-summary"');
  });

  it('renders ProjectTimeBillingHandoffDialog with exact hours, decimal.js total, and Finance-off hint when Finance is disabled', () => {
    const handoff: ProjectTimeInvoiceHandoffResult = {
      projectId: PROJECT_ID,
      projectName: 'Triển khai ERP',
      clientPartyId: PARTY_ID,
      budgetCurrency: 'VND',
      entryCount: 3,
      entryIds: [
        '01900000-0000-7000-8000-000000000901',
        '01900000-0000-7000-8000-000000000902',
        '01900000-0000-7000-8000-000000000903',
      ],
      totalMinutes: 150,
      totalHours: '2.50',
      totalAmount: '1250000.00',
      effectiveUnitPrice: '500000.00',
      lineDescription: 'Dịch vụ dự án: Triển khai ERP (3 lượt giờ công)',
      suggestedRef: 'TIME-01900000-20261212',
      truncated: false,
    };
    state.queryClient.setQueryData(
      orpc.projects.timeInvoiceHandoff.queryOptions({ input: { projectId: PROJECT_ID } }).queryKey,
      handoff,
    );

    const htmlOn = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectTimeBillingHandoffDialog
          open
          onOpenChange={() => undefined}
          slug="acme"
          projectId={PROJECT_ID}
        />,
      ),
    );
    expect(htmlOn).toContain('Chuyển giờ công sang hóa đơn nháp');
    expect(htmlOn).toContain('3 lượt');
    expect(htmlOn).toContain('1.250.000 VND');
    expect(htmlOn).toContain('Mở hóa đơn nháp');

    state.modules = ['projects'];
    const htmlOff = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectTimeBillingHandoffDialog
          open
          onOpenChange={() => undefined}
          slug="acme"
          projectId={PROJECT_ID}
        />,
      ),
    );
    expect(htmlOff).toContain('data-testid="handoff-finance-off-hint"');
    expect(htmlOff).toContain('Đánh dấu đã lập HĐ');
  });
});
