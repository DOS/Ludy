// SPDX-License-Identifier: AGPL-3.0-only
// Interactive DOM and SSR tests for HR Stage 39C Web UI review follow-ups (#11102):
// 1. Cross-month original-line inspection in an inline detail drawer without altering active filters.
// 2. Explicit loading/error states for manual clawback source picker (zero fallback to filtered table items).
// 3. All-months Ly brief button disabled, periodMonth badge displayed, and no single-month margin-spike
//    styling applied to all-months summary strip.
// 4. Server-aggregated summary.eligibleRevenueVnd rendered on HrSelfCommissionStatementCard (>200 rows).
// 5. Unfiltered currentEmployeeId derivation from commissionEmployees roster.
// 6. Non-beneficiary draft creator can click Reject (with decision note) as well as Cancel while Approve
//    stays blocked; beneficiary still has Approve/Reject/Cancel blocked in multi-approver orgs.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrCommissionBriefResult,
  HrCommissionPlanListResult,
  HrCommissionStatementLineView,
  HrCommissionStatementListResult,
  HrDepartmentView,
  HrEmployeeSummary,
  HrSelfCommissionStatementListResult,
  LegalEntity,
} from '@ludy/kernel-contract';
import { VN_SME_COMMISSION_PRESETS } from '@ludy/l10n-vn';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const LE_A = '00000000-0000-7000-8000-000000111001';
const DEPT_SALES = '00000000-0000-7000-8000-000000111011';
const DEPT_OPS = '00000000-0000-7000-8000-000000111012';
const EMP_ADMIN = '00000000-0000-7000-8000-000000111020';
const EMP_REP_A = '00000000-0000-7000-8000-000000111021';
const USER_ADMIN = '00000000-0000-7000-8000-000000111031';
const USER_MANAGER = '00000000-0000-7000-8000-000000111032';
const PLAN_ID = '00000000-0000-7000-8000-000000111041';
const LINE_PRIOR_OCT = '00000000-0000-7000-8000-000000111051';
const LINE_DEC_CLAWBACK = '00000000-0000-7000-8000-000000111052';
const LINE_DEC_DRAFT = '00000000-0000-7000-8000-000000111053';
const LINE_DEC_APPROVED = '00000000-0000-7000-8000-000000111054';
const ORDER_OCT = '00000000-0000-7000-8000-000000111061';
const DEAL_OCT = '00000000-0000-7000-8000-000000111071';

interface MockListQueryInput {
  legalEntityId?: string;
  periodMonth?: string;
  employeeId?: string;
  status?: string;
  lineKind?: string;
  limit?: number;
}

const mockState = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  listHandler: null as null | ((input: MockListQueryInput) => Promise<HrCommissionStatementListResult>),
  plansResponse: null as HrCommissionPlanListResult | null,
  rejectSpy: vi.fn(async (input: { lineId: string; decisionNote: string }) => ({
    lineId: input.lineId,
    periodMonth: '2026-12',
    employeeId: '00000000-0000-7000-8000-000000111021',
    lineKind: 'commission',
    status: 'rejected',
    commissionAmountVnd: '6000000',
    effectiveRatePct: '4.000',
  })),
  briefSpy: vi.fn(),
  recordedListInputs: [] as MockListQueryInput[],
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['hr', 'finance', 'crm'] }),
}));

vi.mock('../src/lib/hr-currency.ts', () => ({
  useHrCurrency: () => 'VND',
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  mockState.qc = new QC({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const key = path.join('.');
            const input = (opts?.input ?? {}) as MockListQueryInput;
            return {
              queryKey: [...path, input],
              queryFn: async () => {
                if (key === 'hr.commission.statement.list') {
                  mockState.recordedListInputs.push(input);
                  if (mockState.listHandler) return mockState.listHandler(input);
                  throw new Error('listHandler not configured');
                }
                if (key === 'hr.commission.plan.list') {
                  return (
                    mockState.plansResponse ?? {
                      legalEntityId: LE_A,
                      usingDefaults: true,
                      presets: [],
                      items: [],
                    }
                  );
                }
                if (key === 'hr.payroll.runs.list') {
                  return [];
                }
                throw new Error(`unexpected query: ${key}`);
              },
            };
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      hr: {
        commission: {
          plan: { upsert: vi.fn(), archive: vi.fn() },
          statement: {
            preview: vi.fn(),
            generate: vi.fn(),
            createManual: vi.fn(),
            approve: vi.fn(),
            reject: mockState.rejectSpy,
            cancel: vi.fn(),
          },
          clawback: { scan: vi.fn(), create: vi.fn() },
          syncPayroll: vi.fn(),
          exportXlsx: vi.fn(),
          brief: mockState.briefSpy,
        },
      },
    },
    queryClient: mockState.qc,
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
  };
});

// Install scoped DOM with `oninput` and `onchange` before loading react-dom/client so React 19 tracks form input and select events on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  HrSalesCommissionWorkbench,
  canApproveCommissionLine,
  canRejectCommissionLine,
} = await import('../src/components/hr-sales-commission-workbench.tsx');
const { HrSelfCommissionStatementCard } = await import(
  '../src/components/hr-self-commission-card.tsx'
);
const { deriveCurrentEmployeeId } = await import('../src/routes/hr-employees.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const domHarness = createScopedDomHarness();

function installInteractiveDom(): FakeDomNode {
  const body = domHarness.installScopedDom();
  (globalThis.document as unknown as Record<string, unknown>).oninput = null;
  (globalThis.document as unknown as Record<string, unknown>).onchange = null;
  return body;
}

function makeLine(
  over: Partial<HrCommissionStatementLineView> & { id: string },
): HrCommissionStatementLineView {
  return {
    legalEntityId: LE_A,
    periodMonth: '2026-12',
    employeeId: EMP_REP_A,
    employeeName: 'Nguyễn Minh Anh',
    departmentId: DEPT_SALES,
    departmentName: 'Kinh doanh B2B',
    planId: PLAN_ID,
    planName: 'Hoa hồng B2B',
    lineKind: 'commission',
    sourceKind: 'crm_sales_order',
    sourceOrderId: ORDER_OCT,
    sourceOrderNumber: 'SO-2026-1201',
    sourceDealId: DEAL_OCT,
    orderDate: '2026-12-05',
    settlementState: 'paid',
    splitPct: '100',
    eligibleRevenueVnd: '150000000',
    quotaTargetVnd: null,
    quotaAttainmentPct: null,
    effectiveRatePct: '4.000',
    commissionAmountVnd: '6000000',
    clawbackOfLineId: null,
    status: 'draft',
    note: null,
    decisionNote: null,
    reviewedBy: null,
    reviewedAt: null,
    payrollRunId: null,
    syncedAt: null,
    createdBy: USER_ADMIN,
    createdAt: '2026-12-10T09:00:00.000Z',
    updatedAt: '2026-12-10T09:00:00.000Z',
    ...over,
  };
}

function makeEntity(): LegalEntity {
  return {
    id: LE_A,
    name: 'Công ty TNHH Hoa Mai',
    kind: 'company',
    taxCode: '0312345678',
    parentId: null,
    isDefault: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function makeDepartment(id: string, name: string, managerUserId: string | null): HrDepartmentView {
  return {
    id,
    legalEntityId: LE_A,
    name,
    code: id === DEPT_SALES ? 'SALES' : 'OPS',
    payFunction: 'sales',
    managerUserId,
    managerName: managerUserId ? 'Lê Hoàng Nam' : null,
    archivedAt: null,
    activeEmployees: 2,
    activeBaseWageTotal: '40000000',
  };
}

function makeEmployee(
  id: string,
  displayName: string,
  departmentId: string,
  linkedUserId: string | null,
): HrEmployeeSummary {
  return {
    id,
    legalEntityId: LE_A,
    displayName,
    departmentId,
    departmentName: departmentId === DEPT_SALES ? 'Kinh doanh B2B' : 'Vận hành',
    jobTitle: 'Nhân viên',
    linkedUserId,
    linkedMemberName: null,
    status: 'active',
    endedOn: null,
    isForeign: false,
    workPermitExempt: true,
    workPermitExpiresOn: null,
    hasWorkPermitNumber: false,
    current: null,
    hasIdentityNumber: true,
    hasAccountNumber: true,
    contractAlerts: [],
  };
}

function makeSummary(
  over: Partial<HrCommissionStatementListResult['summary']> = {},
): HrCommissionStatementListResult['summary'] {
  return {
    draftCount: 1,
    approvedCount: 0,
    rejectedCount: 0,
    cancelledCount: 0,
    syncedCount: 0,
    unsyncedApprovedCount: 0,
    eligibleRevenueVnd: '150000000',
    grossCommissionVnd: '6000000',
    totalClawbackVnd: '0',
    rawNetVnd: '6000000',
    payableCommissionVnd: '6000000',
    carryoverClawbackVnd: '0',
    art102FloorApplied: false,
    ...over,
  };
}

function renderHtml(ui: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={mockState.qc}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );
}

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setFakeInputValue(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  fakeValueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function setFakeSelectValue(node: FakeDomNode, nextValue: string): void {
  for (const opt of node.options) {
    opt.selected = opt.value === nextValue;
  }
  fakeValueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

async function flushUntil(predicate: () => boolean, maxTicks = 30): Promise<void> {
  for (let i = 0; i < maxTicks; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe('HR Stage 39C Web UI review follow-ups (#11102)', () => {
  beforeEach(() => {
    mockState.qc.clear();
    mockState.listHandler = null;
    mockState.plansResponse = {
      legalEntityId: LE_A,
      usingDefaults: true,
      presets: VN_SME_COMMISSION_PRESETS.map((p) => ({ ...p, tiers: [...p.tiers] })),
      items: [],
    };
    mockState.rejectSpy.mockClear();
    mockState.briefSpy.mockClear();
    mockState.recordedListInputs = [];
    setActiveLocale('vi');
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('1. inspects a cross-month clawback original line in an inline detail drawer without altering active filters', async () => {
    const octOriginalLine = makeLine({
      id: LINE_PRIOR_OCT,
      periodMonth: '2026-10',
      status: 'approved',
      sourceOrderNumber: 'SO-2026-1009',
      orderDate: '2026-10-12',
      eligibleRevenueVnd: '200000000',
      commissionAmountVnd: '8000000',
    });
    const decClawbackLine = makeLine({
      id: LINE_DEC_CLAWBACK,
      periodMonth: '2026-12',
      lineKind: 'clawback',
      status: 'draft',
      settlementState: 'cancelled',
      sourceOrderNumber: 'SO-2026-1009',
      eligibleRevenueVnd: '0',
      commissionAmountVnd: '-4000000',
      clawbackOfLineId: LINE_PRIOR_OCT,
      createdBy: USER_MANAGER,
    });

    mockState.listHandler = async (input) => {
      // Dedicated origin inspector fetch omits periodMonth and asks for approved commission lines
      if (!input.periodMonth && input.employeeId === EMP_REP_A && input.lineKind === 'commission') {
        return {
          legalEntityId: LE_A,
          periodMonth: null,
          summary: makeSummary({ approvedCount: 1, draftCount: 0, eligibleRevenueVnd: '200000000' }),
          items: [octOriginalLine],
        };
      }
      return {
        legalEntityId: LE_A,
        periodMonth: input.periodMonth ?? null,
        summary: makeSummary({ draftCount: 1, approvedCount: 0, eligibleRevenueVnd: '0' }),
        items: [decClawbackLine],
      };
    };

    const body = installInteractiveDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.qc}>
          <I18nProvider>
            <HrSalesCommissionWorkbench
              mode="admin"
              entities={[makeEntity()]}
              departments={[makeDepartment(DEPT_SALES, 'Kinh doanh B2B', USER_MANAGER)]}
              employees={[makeEmployee(EMP_REP_A, 'Nguyễn Minh Anh', DEPT_SALES, null)]}
              currentUserId={USER_ADMIN}
              currentEmployeeId={EMP_ADMIN}
              initialMonth="2026-12"
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await flushUntil(
      () => container.querySelector('[data-testid="hr-commission-clawback-origin-link"]') !== null,
    );

    const monthInputBefore = container.querySelector(
      '[data-testid="hr-commission-month-input"]',
    ) as FakeDomNode;
    expect(monthInputBefore.value).toBe('2026-12');

    // Click the clawback origin link
    const originBtn = container.querySelector(
      '[data-testid="hr-commission-clawback-origin-link"]',
    ) as FakeDomNode;
    await act(async () => {
      originBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    await flushUntil(
      () => container.querySelector('[data-testid="hr-commission-origin-detail-body"]') !== null,
    );

    // Inline detail drawer displays the prior-month original line
    const drawer = container.querySelector(
      '[data-testid="hr-commission-origin-detail-drawer"]',
    ) as FakeDomNode;
    expect(drawer).not.toBeNull();
    expect(drawer.textContent).toContain('2026-10');
    expect(drawer.textContent).toContain('SO-2026-1009');
    expect(drawer.textContent).toContain('Nguyễn Minh Anh');

    // Active periodMonth filter was NOT cleared or modified
    const monthInputAfter = container.querySelector(
      '[data-testid="hr-commission-month-input"]',
    ) as FakeDomNode;
    expect(monthInputAfter.value).toBe('2026-12');

    // Close button dismisses the inline drawer cleanly
    const closeBtn = container.querySelector(
      '[data-testid="hr-commission-origin-detail-close"]',
    ) as FakeDomNode;
    await act(async () => {
      closeBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="hr-commission-origin-detail-drawer"]')).toBeNull();
  });

  it('2. shows explicit loading and error states for manual clawback source picker without falling back to table items', async () => {
    const decApprovedLine = makeLine({
      id: LINE_DEC_APPROVED,
      periodMonth: '2026-12',
      status: 'approved',
      sourceOrderNumber: 'SO-TABLE-FALLBACK-MUST-NOT-LEAK',
      commissionAmountVnd: '5000000',
    });

    let rejectSourceQuery!: (err: Error) => void;
    mockState.listHandler = async (input) => {
      if (!input.periodMonth && input.employeeId === EMP_REP_A && input.lineKind === 'commission') {
        return new Promise<HrCommissionStatementListResult>((_resolve, reject) => {
          rejectSourceQuery = reject;
        });
      }
      return {
        legalEntityId: LE_A,
        periodMonth: input.periodMonth ?? null,
        summary: makeSummary({ approvedCount: 1, draftCount: 0 }),
        items: [decApprovedLine],
      };
    };

    const body = installInteractiveDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.qc}>
          <I18nProvider>
            <HrSalesCommissionWorkbench
              mode="admin"
              entities={[makeEntity()]}
              departments={[makeDepartment(DEPT_SALES, 'Kinh doanh B2B', USER_MANAGER)]}
              employees={[makeEmployee(EMP_REP_A, 'Nguyễn Minh Anh', DEPT_SALES, null)]}
              currentUserId={USER_ADMIN}
              currentEmployeeId={EMP_ADMIN}
              initialMonth="2026-12"
              initialManualFormOpen={true}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await flushUntil(
      () => container.querySelector('[data-testid="hr-commission-manual-kind-select"]') !== null,
    );

    // Switch manual line kind to clawback
    const kindSelect = container.querySelector(
      '[data-testid="hr-commission-manual-kind-select"]',
    ) as FakeDomNode;
    await act(async () => {
      setFakeSelectValue(kindSelect, 'clawback');
    });

    await flushUntil(
      () =>
        container.querySelector('[data-testid="hr-commission-manual-original-loading"]') !== null,
    );

    // While loading: explicit loading indicator is shown, select is NOT rendered with table fallback
    expect(
      container.querySelector('[data-testid="hr-commission-manual-original-loading"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="hr-commission-manual-original-select"]'),
    ).toBeNull();
    const manualForm = container.querySelector(
      '[data-testid="hr-commission-manual-form"]',
    ) as FakeDomNode;
    expect(manualForm.textContent).not.toContain('SO-TABLE-FALLBACK-MUST-NOT-LEAK');
    const submitBtnWhileLoading = container.querySelector(
      '[data-testid="hr-commission-manual-submit-btn"]',
    ) as FakeDomNode;
    expect(submitBtnWhileLoading.disabled).toBe(true);

    // Reject the source query -> explicit error + retry UI is shown, still zero fallback to table items
    await act(async () => {
      rejectSourceQuery(new Error('network unavailable'));
    });

    await flushUntil(
      () => container.querySelector('[data-testid="hr-commission-manual-original-error"]') !== null,
    );
    expect(
      container.querySelector('[data-testid="hr-commission-manual-original-error"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="hr-commission-manual-original-retry"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="hr-commission-manual-original-select"]'),
    ).toBeNull();
    expect(manualForm.textContent).not.toContain('SO-TABLE-FALLBACK-MUST-NOT-LEAK');
    const submitBtnOnError = container.querySelector(
      '[data-testid="hr-commission-manual-submit-btn"]',
    ) as FakeDomNode;
    expect(submitBtnOnError.disabled).toBe(true);
  });

  it('3. disables Ly brief in all-months view, displays lyBrief.periodMonth badge, and omits single-month margin-spike styling in all-months view', () => {
    const highMarginLine = makeLine({
      id: LINE_DEC_DRAFT,
      eligibleRevenueVnd: '10000000',
      commissionAmountVnd: '3000000', // 30% > 25%
    });
    const spikeBrief: HrCommissionBriefResult = {
      legalEntityId: LE_A,
      periodMonth: '2026-12',
      scope: 'org',
      checks: [
        {
          code: 'commission_pool_margin_spike',
          severity: 'warn',
          count: 1,
          llmCost: 0,
          summaryVi: 'Quỹ hoa hồng vượt ngưỡng.',
          summaryEn: 'Commission pool exceeded threshold.',
        },
      ],
      summary: 'Tóm tắt kỳ 2026-12.',
      highlights: [],
      nextActions: [],
      ai: { ok: false, reason: 'off' },
      tainted: true,
      humanApprovalRequired: true,
    };
    const listData: HrCommissionStatementListResult = {
      legalEntityId: LE_A,
      periodMonth: null,
      summary: makeSummary({ eligibleRevenueVnd: '10000000', grossCommissionVnd: '3000000' }),
      items: [highMarginLine],
    };

    // All-months view (initialMonth="")
    const allMonthsHtml = renderHtml(
      <HrSalesCommissionWorkbench
        mode="admin"
        entities={[makeEntity()]}
        initialMonth=""
        listOverride={listData}
        briefOverride={spikeBrief}
        lockedRunMonthsOverride={new Set()}
      />,
      'vi',
    );
    // Ly brief button is disabled in all-months view and shows month-required hint
    const briefBtnMatch = allMonthsHtml.match(
      /<button[^>]*data-testid="hr-commission-ly-brief-btn"[^>]*>/,
    );
    expect(briefBtnMatch?.[0]).toMatch(/\sdisabled(?:=""|(?=\s|>))/);
    expect(allMonthsHtml).toContain('data-testid="hr-commission-ly-brief-month-hint"');
    // lyBrief.periodMonth badge is rendered clearly
    expect(allMonthsHtml).toContain('data-testid="hr-commission-ly-brief-period-badge"');
    expect(allMonthsHtml).toContain('>2026-12<');
    // Single-month margin spike warning styling is NOT applied to all-months summary strip
    const marginBadgeAllMonths = allMonthsHtml.match(
      /<span[^>]*data-testid="hr-commission-check-margin"[^>]*>/,
    );
    expect(marginBadgeAllMonths?.[0]).toBeTruthy();
    expect(marginBadgeAllMonths?.[0]).not.toContain('warning');

    // Single-month view (initialMonth="2026-12") enables brief button and applies warning variant
    const singleMonthHtml = renderHtml(
      <HrSalesCommissionWorkbench
        mode="admin"
        entities={[makeEntity()]}
        initialMonth="2026-12"
        listOverride={{ ...listData, periodMonth: '2026-12' }}
        briefOverride={spikeBrief}
        lockedRunMonthsOverride={new Set()}
      />,
      'vi',
    );
    const singleBriefBtn = singleMonthHtml.match(
      /<button[^>]*data-testid="hr-commission-ly-brief-btn"[^>]*>/,
    );
    expect(singleBriefBtn?.[0]).not.toMatch(/\sdisabled(?:=""|(?=\s|>))/);
    expect(singleMonthHtml).not.toContain('data-testid="hr-commission-ly-brief-month-hint"');
    const marginBadgeSingleMonth = singleMonthHtml.match(
      /<span[^>]*data-testid="hr-commission-check-margin"[^>]*>/,
    );
    expect(marginBadgeSingleMonth?.[0]).toContain('warning');
  });

  it('4. renders server-aggregated summary.eligibleRevenueVnd on HrSelfCommissionStatementCard even when items are paginated', () => {
    const paginatedSelfData: HrSelfCommissionStatementListResult = {
      employeeId: EMP_REP_A,
      periodMonth: null,
      activePlan: null,
      summary: makeSummary({
        approvedCount: 250,
        draftCount: 0,
        eligibleRevenueVnd: '500000000',
        grossCommissionVnd: '15000000',
        payableCommissionVnd: '15000000',
      }),
      // Only 1 row returned (150M) while server-aggregated total across >200 rows is 500M
      items: [
        makeLine({
          id: LINE_DEC_APPROVED,
          status: 'approved',
          eligibleRevenueVnd: '150000000',
          commissionAmountVnd: '4500000',
        }),
      ],
    };

    const html = renderHtml(
      <HrSelfCommissionStatementCard dataOverride={paginatedSelfData} initialMonth="" />,
      'vi',
    );
    const eligibleMatch = html.match(
      /data-testid="hr-self-commission-eligible-revenue"[^>]*>([\s\S]*?)<\/dd>/,
    );
    expect(eligibleMatch?.[1]).toContain('500.000.000');
    expect(eligibleMatch?.[1]).not.toContain('150.000.000');
  });

  it('5. derives currentEmployeeId from unfiltered commissionEmployees roster rather than department-filtered allRows', () => {
    const salesRep = makeEmployee(EMP_REP_A, 'Nguyễn Minh Anh', DEPT_SALES, null);
    const opsAdmin = makeEmployee(EMP_ADMIN, 'Quản Trị Nhân Sự', DEPT_OPS, USER_ADMIN);
    const filteredDirectoryRows = [salesRep]; // Department filter hides opsAdmin
    const unfilteredCommissionEmployees = [salesRep, opsAdmin];

    expect(deriveCurrentEmployeeId(filteredDirectoryRows, USER_ADMIN)).toBeNull();
    expect(deriveCurrentEmployeeId(unfilteredCommissionEmployees, USER_ADMIN)).toBe(EMP_ADMIN);
    expect(deriveCurrentEmployeeId(unfilteredCommissionEmployees, null)).toBeNull();
  });

  it('6. allows non-beneficiary draft creators to click Reject as well as Cancel while keeping beneficiary self-rejection blocked', async () => {
    const createdByAdminForRep = makeLine({
      id: LINE_DEC_DRAFT,
      employeeId: EMP_REP_A,
      createdBy: USER_ADMIN,
      status: 'draft',
    });
    const ownBeneficiaryLine = makeLine({
      id: LINE_DEC_APPROVED,
      employeeId: EMP_ADMIN,
      createdBy: USER_MANAGER,
      status: 'draft',
    });

    // Pure guard assertions matching backend commissionStatementReject
    expect(
      canApproveCommissionLine(createdByAdminForRep, {
        currentUserId: USER_ADMIN,
        currentEmployeeId: EMP_ADMIN,
        isSoleOwnerOpc: false,
        payrollMonthLocked: false,
      }),
    ).toEqual({ allowed: false, reason: 'self_approval_blocked' });
    expect(
      canRejectCommissionLine(createdByAdminForRep, {
        currentEmployeeId: EMP_ADMIN,
        isSoleOwnerOpc: false,
        payrollMonthLocked: false,
      }),
    ).toEqual({ allowed: true, reason: 'ok' });
    expect(
      canRejectCommissionLine(ownBeneficiaryLine, {
        currentEmployeeId: EMP_ADMIN,
        isSoleOwnerOpc: false,
        payrollMonthLocked: false,
      }),
    ).toEqual({ allowed: false, reason: 'self_rejection_blocked' });
    expect(
      canRejectCommissionLine(ownBeneficiaryLine, {
        currentEmployeeId: EMP_ADMIN,
        isSoleOwnerOpc: true,
        payrollMonthLocked: false,
      }),
    ).toEqual({ allowed: true, reason: 'sole_owner_opc' });

    // Interactive DOM proof: non-beneficiary draft creator types a decision note and clicks Reject
    const listData: HrCommissionStatementListResult = {
      legalEntityId: LE_A,
      periodMonth: '2026-12',
      summary: makeSummary({ draftCount: 1 }),
      items: [createdByAdminForRep],
    };

    const body = installInteractiveDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.qc}>
          <I18nProvider>
            <HrSalesCommissionWorkbench
              mode="admin"
              entities={[makeEntity()]}
              departments={[makeDepartment(DEPT_SALES, 'Kinh doanh B2B', USER_MANAGER)]}
              employees={[
                makeEmployee(EMP_REP_A, 'Nguyễn Minh Anh', DEPT_SALES, null),
                makeEmployee(EMP_ADMIN, 'Quản Trị Nhân Sự', DEPT_OPS, USER_ADMIN),
              ]}
              currentUserId={USER_ADMIN}
              currentEmployeeId={EMP_ADMIN}
              isSoleOwnerOpc={false}
              initialMonth="2026-12"
              listOverride={listData}
              plansOverride={mockState.plansResponse!}
              lockedRunMonthsOverride={new Set()}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    const approveBtn = container.querySelector(
      '[data-testid="hr-commission-approve-btn"]',
    ) as FakeDomNode;
    const rejectBtn = container.querySelector(
      '[data-testid="hr-commission-reject-btn"]',
    ) as FakeDomNode;
    const cancelBtn = container.querySelector(
      '[data-testid="hr-commission-cancel-btn"]',
    ) as FakeDomNode;
    const noteInput = container.querySelector(
      '[data-testid="hr-commission-decision-note-input"]',
    ) as FakeDomNode;

    // Approve is disabled (creator cannot self-approve), Cancel is enabled, Reject needs note first
    expect(approveBtn.disabled).toBe(true);
    expect(cancelBtn.disabled).toBe(false);
    expect(rejectBtn.disabled).toBe(true);

    // Type rejection reason -> Reject button becomes enabled and invokes client.hr.commission.statement.reject
    await act(async () => {
      setFakeInputValue(noteInput, 'Sai doanh thu ghi nhận');
    });

    const rejectBtnEnabled = container.querySelector(
      '[data-testid="hr-commission-reject-btn"]',
    ) as FakeDomNode;
    expect(rejectBtnEnabled.disabled).toBe(false);

    await act(async () => {
      rejectBtnEnabled.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(mockState.rejectSpy).toHaveBeenCalledWith({
      lineId: LINE_DEC_DRAFT,
      decisionNote: 'Sai doanh thu ghi nhận',
    });
  });
});
