// SPDX-License-Identifier: AGPL-3.0-only
// SSR UI, watch-routing, isolation, a11y & i18n tests for HR Stage 39C Slice 3 (#10857):
// Automated Sales Commission & Multi-Tier Incentive Engine on /hr/my and /hr/employees.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrActionFeedItem,
  HrCommissionBriefResult,
  HrCommissionClawbackScanResult,
  HrCommissionPlanListResult,
  HrCommissionPlanView,
  HrCommissionStatementLineView,
  HrCommissionStatementListResult,
  HrCommissionStatementPreviewResult,
  HrDepartmentView,
  HrEmployeeSummary,
  HrSelfCommissionStatementListResult,
  LegalEntity,
} from '@ludy/kernel-contract';
import { VN_SME_COMMISSION_PRESETS } from '@ludy/l10n-vn';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import {
  HR_WATCH_ID_PREFIX,
  hrWatchHref,
  hrWatchStatus,
  hrWatchesToTasks,
  type HrWatchLabels,
} from '../src/lib/vy-hr-watches.ts';

const cache = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['hr', 'finance', 'crm'] }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: [...path, opts?.input ?? {}],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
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
          plan: {
            upsert: vi.fn(),
            archive: vi.fn(),
          },
          statement: {
            preview: vi.fn(),
            generate: vi.fn(),
            createManual: vi.fn(),
            approve: vi.fn(),
            reject: vi.fn(),
            cancel: vi.fn(),
          },
          clawback: {
            scan: vi.fn(),
            create: vi.fn(),
          },
          syncPayroll: vi.fn(),
          exportXlsx: vi.fn(),
          brief: vi.fn(),
        },
      },
    },
    queryClient: cache.current,
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
  };
});

const {
  HrSelfCommissionStatementCard,
  formatCommissionTierLabel,
  shouldHideSelfCommissionCard,
  sumSelfEligibleRevenueVnd,
} = await import('../src/components/hr-self-commission-card.tsx');
const {
  HrSalesCommissionWorkbench,
  canApproveCommissionLine,
  commissionErrorKey,
  computeDeterministicCommissionFlags,
  extractCommissionErrorCode,
  isClawbackScanValidForPeriod,
  normalizeCommissionDecimalInput,
  normalizeCommissionPctInput,
  parseClawbackDraftItems,
} = await import('../src/components/hr-sales-commission-workbench.tsx');
const {
  readsCommissionsSection,
  resolveEmployeesTabParam,
} = await import('../src/routes/hr-employees.tsx');
const { resolveHrMyTabParam } = await import('../src/routes/hr-my.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const LE_A = '00000000-0000-7000-8000-000000004001';
const LE_B = '00000000-0000-7000-8000-000000004002';
const DEPT_SALES = '00000000-0000-7000-8000-000000004010';
const EMP_REP_A = '00000000-0000-7000-8000-000000004021';
const EMP_REP_B = '00000000-0000-7000-8000-000000004022';
const USER_ADMIN = '00000000-0000-7000-8000-000000004031';
const USER_MANAGER = '00000000-0000-7000-8000-000000004032';
const PLAN_ID = '00000000-0000-7000-8000-000000004041';
const LINE_1 = '00000000-0000-7000-8000-000000004051';
const LINE_2 = '00000000-0000-7000-8000-000000004052';
const LINE_CLAWBACK = '00000000-0000-7000-8000-000000004053';
const ORDER_1 = '00000000-0000-7000-8000-000000004061';
const DEAL_1 = '00000000-0000-7000-8000-000000004071';
const RUN_ID = '00000000-0000-7000-8000-000000004081';

function makePlan(over: Partial<HrCommissionPlanView> = {}): HrCommissionPlanView {
  return {
    id: PLAN_ID,
    legalEntityId: LE_A,
    name: 'Hoa hồng bậc thang B2B 2026',
    presetKind: 'progressive_tiers',
    recognitionBasis: 'collected_131',
    revenueBasis: 'subtotal_ex_vat',
    flatRatePct: null,
    tiers: [
      { minVnd: '0', maxVnd: '100000000', ratePct: '2.000' },
      { minVnd: '100000000', maxVnd: '300000000', ratePct: '4.000' },
      { minVnd: '300000000', maxVnd: null, ratePct: '6.000' },
    ],
    defaultClawbackEnabled: true,
    departmentId: null,
    departmentName: null,
    employeeId: null,
    employeeName: null,
    isDefault: true,
    active: true,
    effectiveFrom: '2026-01-01',
    effectiveTo: null,
    note: null,
    createdBy: USER_ADMIN,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...over,
  };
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
    planName: 'Hoa hồng bậc thang B2B 2026',
    lineKind: 'commission',
    sourceKind: 'crm_sales_order',
    sourceOrderId: ORDER_1,
    sourceOrderNumber: 'SO-2026-1201',
    sourceDealId: DEAL_1,
    orderDate: '2026-12-05',
    settlementState: 'paid',
    splitPct: '100',
    eligibleRevenueVnd: '150000000',
    quotaTargetVnd: '120000000',
    quotaAttainmentPct: '125.00',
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

function makeEntity(id: string, name: string, isDefault: boolean): LegalEntity {
  return {
    id,
    name,
    kind: 'company',
    taxCode: '0312345678',
    parentId: null,
    isDefault,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function makeDepartment(id: string, name: string): HrDepartmentView {
  return {
    id,
    legalEntityId: LE_A,
    name,
    code: 'SALES',
    payFunction: 'sales',
    managerUserId: USER_MANAGER,
    managerName: 'Lê Hoàng Nam',
    archivedAt: null,
    activeEmployees: 4,
    activeBaseWageTotal: '80000000',
  };
}

function makeEmployee(id: string, displayName: string): HrEmployeeSummary {
  return {
    id,
    legalEntityId: LE_A,
    displayName,
    departmentId: DEPT_SALES,
    departmentName: 'Kinh doanh B2B',
    jobTitle: 'Nhân viên kinh doanh',
    linkedUserId: null,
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

function wrap(ui: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );
}

function collectStrings(obj: unknown, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  if (!obj || typeof obj !== 'object') return out;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') {
      out[path] = v;
    } else if (v && typeof v === 'object') {
      Object.assign(out, collectStrings(v, path));
    }
  }
  return out;
}

function placeholdersOf(text: string): string[] {
  return [...text.matchAll(/\{([a-zA-Z0-9_]+)(?:,[^}]*)?\}/g)]
    .map((m) => m[1] ?? '')
    .filter(Boolean)
    .sort();
}

const WATCH_LABELS: HrWatchLabels = {
  ownerName: 'Ly',
  title: (id) => `title:${id}`,
  count: (count) => `${count} items`,
  due: (date) => `Due ${date}`,
  noDue: 'No due date',
  sourceType: 'HR',
  openStep: 'Open the HR screen',
};

describe('HR Stage 39C Slice 3 (#10857): Sales Commission Web UI', () => {
  beforeEach(() => {
    cache.current.clear();
  });

  it('computes pure helper guards, decimal and percentage normalization, deterministic Ly flags, and error code mappings', () => {
    expect(normalizeCommissionDecimalInput('15.000.000', 'vi')).toBe('15000000');
    expect(normalizeCommissionDecimalInput('3,5', 'vi')).toBe('3.5');
    expect(normalizeCommissionDecimalInput('15,000,000.50', 'en')).toBe('15000000.50');
    expect(normalizeCommissionDecimalInput('-500000', 'vi', true)).toBe('-500000');
    expect(normalizeCommissionDecimalInput('-500000', 'vi', false)).toBe('');
    expect(normalizeCommissionDecimalInput('abc', 'vi')).toBe('');

    // Percentage normalization MUST preserve 3-decimal presets ("3.000", "2.000") in VI locale
    expect(normalizeCommissionPctInput('3.000')).toBe('3.000');
    expect(normalizeCommissionPctInput('2.000')).toBe('2.000');
    expect(normalizeCommissionPctInput('3,5')).toBe('3.5');
    expect(normalizeCommissionPctInput('80.00')).toBe('80.00');
    expect(normalizeCommissionPctInput('100')).toBe('100');
    expect(normalizeCommissionPctInput('1,234.5')).toBe('');
    expect(normalizeCommissionPctInput('abc')).toBe('');

    expect(extractCommissionErrorCode({ data: { code: 'HR_SELF_APPROVAL_BLOCKED' } })).toBe(
      'HR_SELF_APPROVAL_BLOCKED',
    );
    expect(
      extractCommissionErrorCode(new Error('trigger failed: HR_COMMISSION_LATER_LINE_EXISTS')),
    ).toBe('HR_COMMISSION_LATER_LINE_EXISTS');
    expect(commissionErrorKey('HR_SELF_APPROVAL_BLOCKED')).toBe('selfApprovalBlocked');
    expect(commissionErrorKey('HR_RUN_NOT_DRAFT')).toBe('runNotDraft');
    expect(commissionErrorKey('HR_COMMISSION_LATER_LINE_EXISTS')).toBe('laterLineExists');
    expect(commissionErrorKey('HR_COMMISSION_DEPARTMENT_FORBIDDEN')).toBe('departmentForbidden');
    expect(commissionErrorKey('UNKNOWN_CODE')).toBeNull();

    // Anti-self-approval + sole-owner OPC exception
    const ownLine = makeLine({ id: LINE_1, employeeId: EMP_REP_A, createdBy: USER_ADMIN });
    expect(
      canApproveCommissionLine(ownLine, {
        currentUserId: USER_ADMIN,
        currentEmployeeId: EMP_REP_A,
        isSoleOwnerOpc: false,
        payrollMonthLocked: false,
      }),
    ).toEqual({ allowed: false, reason: 'self_approval_blocked' });
    expect(
      canApproveCommissionLine(ownLine, {
        currentUserId: USER_ADMIN,
        currentEmployeeId: EMP_REP_A,
        isSoleOwnerOpc: true,
        payrollMonthLocked: false,
      }),
    ).toEqual({ allowed: true, reason: 'sole_owner_opc' });
    expect(
      canApproveCommissionLine(ownLine, {
        currentUserId: USER_MANAGER,
        currentEmployeeId: EMP_REP_B,
        isSoleOwnerOpc: false,
        payrollMonthLocked: true,
      }),
    ).toEqual({ allowed: false, reason: 'payroll_locked' });

    // Deterministic 3-check computation (unpaid 131, duplicate/clawback, >25% margin spike)
    const unpaidLine = makeLine({
      id: LINE_1,
      settlementState: 'unpaid',
      eligibleRevenueVnd: '10000000',
      commissionAmountVnd: '3000000',
    });
    const dupLine = makeLine({
      id: LINE_2,
      settlementState: 'paid',
      eligibleRevenueVnd: '10000000',
      commissionAmountVnd: '3000000',
    });
    const clawbackDraft = makeLine({
      id: LINE_CLAWBACK,
      lineKind: 'clawback',
      settlementState: 'cancelled',
      eligibleRevenueVnd: '0',
      commissionAmountVnd: '-1000000',
      clawbackOfLineId: LINE_1,
    });
    const flags = computeDeterministicCommissionFlags([unpaidLine, dupLine, clawbackDraft]);
    expect(flags.unpaidOrderRiskCount).toBe(1);
    expect(flags.clawbackOrDuplicateCount).toBe(3); // duplicate pair + draft clawback
    expect(flags.marginSpikeFlagged).toBe(true); // 6,000,000 / 20,000,000 = 30.0% > 25%
    expect(flags.commissionMarginPct).toBe('30.0');

    // Cross-rep order split > 100% (60% + 50% = 110% on ORDER_1) must be flagged as duplicate/over-split
    const splitOverFlags = computeDeterministicCommissionFlags([
      makeLine({ id: LINE_1, employeeId: EMP_REP_A, sourceOrderId: ORDER_1, splitPct: '60' }),
      makeLine({ id: LINE_2, employeeId: EMP_REP_B, sourceOrderId: ORDER_1, splitPct: '50' }),
    ]);
    expect(splitOverFlags.clawbackOrDuplicateCount).toBe(2);

    // Self-service helpers
    expect(sumSelfEligibleRevenueVnd([unpaidLine, dupLine, clawbackDraft])).toBe('20000000');
    expect(
      formatCommissionTierLabel(
        { minVnd: '300000000', maxVnd: null, ratePct: '6.000' },
        (v) => `${v} VND`,
        'Above',
      ),
    ).toBe('Above 300000000 VND: 6.000%');
    expect(
      formatCommissionTierLabel(
        { minAttainmentPct: '80', maxAttainmentPct: '100', ratePct: '3' },
        (v) => v,
        'Above',
      ),
    ).toBe('80% - 100%: 3%');
  });

  it('auto-hides /hr/my self commission card when unused and renders active tiers, clawback Art. 102 carryover, and strict salary isolation when active', () => {
    const emptyData: HrSelfCommissionStatementListResult = {
      employeeId: EMP_REP_A,
      periodMonth: '2026-12',
      activePlan: null,
      summary: {
        draftCount: 0,
        approvedCount: 0,
        rejectedCount: 0,
        cancelledCount: 0,
        syncedCount: 0,
        unsyncedApprovedCount: 0,
        eligibleRevenueVnd: '0',
        grossCommissionVnd: '0',
        totalClawbackVnd: '0',
        rawNetVnd: '0',
        payableCommissionVnd: '0',
        carryoverClawbackVnd: '0',
        art102FloorApplied: false,
      },
      items: [],
    };
    expect(shouldHideSelfCommissionCard(emptyData, false)).toBe(true);
    // Keep card visible if the rep has historical statement lines from earlier months
    expect(shouldHideSelfCommissionCard(emptyData, false, true)).toBe(false);
    // Keep card mounted when user has touched the month input (preserves focus during refetches)
    expect(shouldHideSelfCommissionCard(undefined, true)).toBe(false);
    expect(wrap(<HrSelfCommissionStatementCard dataOverride={emptyData} />)).toBe('');

    const activeData: HrSelfCommissionStatementListResult = {
      employeeId: EMP_REP_A,
      periodMonth: '2026-12',
      activePlan: makePlan(),
      summary: {
        draftCount: 0,
        approvedCount: 2,
        rejectedCount: 0,
        cancelledCount: 0,
        syncedCount: 1,
        unsyncedApprovedCount: 1,
        eligibleRevenueVnd: '150000000',
        grossCommissionVnd: '4000000',
        totalClawbackVnd: '-5500000',
        rawNetVnd: '-1500000',
        payableCommissionVnd: '0',
        carryoverClawbackVnd: '1500000',
        art102FloorApplied: true,
      },
      items: [
        makeLine({
          id: LINE_1,
          status: 'approved',
          payrollRunId: RUN_ID,
          splitPct: '60',
          sourceKind: 'manual_batch',
          settlementState: 'manual',
          sourceOrderNumber: 'MANUAL-60-40',
          commissionAmountVnd: '4000000',
        }),
        makeLine({
          id: LINE_CLAWBACK,
          lineKind: 'clawback',
          status: 'approved',
          settlementState: 'cancelled',
          eligibleRevenueVnd: '0',
          commissionAmountVnd: '-5500000',
          clawbackOfLineId: LINE_1,
        }),
      ],
    };

    const html = wrap(<HrSelfCommissionStatementCard dataOverride={activeData} />, 'vi');
    expect(html).toContain('data-testid="hr-self-commission-card"');
    expect(html).toContain('data-testid="hr-self-commission-tier-breakdown"');
    expect(html).toContain('data-testid="hr-self-commission-art102-carryover"');
    expect(html).toContain('data-testid="hr-self-commission-synced-badge"');
    expect(html).toContain('MANUAL-60-40');
    expect(html).toContain('Chia 60%');
    expect(html).toContain('Đạt 125.00%');
    expect(html).toContain('max-md:min-h-11');
    // Strict salary isolation: zero BHXH/PIT/base salary terms on the rep's commission card
    expect(html).not.toContain('BHXH');
    expect(html).not.toContain('Thuế TNCN');
    expect(html).not.toContain('Hỏi Ly');
  });

  it('renders /hr/employees admin workbench with VN SME presets, apps_off fallback, manual entry, clawbacks, frozen payroll sync guard, XLSX export, and Ly brief (AI-on & AI-off)', () => {
    const listData: HrCommissionStatementListResult = {
      legalEntityId: LE_A,
      periodMonth: '2026-12',
      summary: {
        draftCount: 2,
        approvedCount: 1,
        rejectedCount: 0,
        cancelledCount: 0,
        syncedCount: 0,
        unsyncedApprovedCount: 1,
        eligibleRevenueVnd: '300000000',
        grossCommissionVnd: '6000000',
        totalClawbackVnd: '-2000000',
        rawNetVnd: '4000000',
        payableCommissionVnd: '4000000',
        carryoverClawbackVnd: '0',
        art102FloorApplied: false,
      },
      items: [
        makeLine({
          id: LINE_1,
          status: 'approved',
          settlementState: 'unpaid',
        }),
        makeLine({
          id: LINE_2,
          employeeId: EMP_REP_A,
          status: 'draft',
          createdBy: USER_ADMIN,
        }),
        makeLine({
          id: LINE_CLAWBACK,
          employeeId: EMP_REP_B,
          employeeName: 'Trần Thu Hà',
          lineKind: 'clawback',
          status: 'draft',
          settlementState: 'cancelled',
          eligibleRevenueVnd: '0',
          commissionAmountVnd: '-2000000',
          clawbackOfLineId: LINE_1,
          createdBy: USER_MANAGER,
        }),
      ],
    };

    const plansData: HrCommissionPlanListResult = {
      legalEntityId: LE_A,
      usingDefaults: true,
      presets: VN_SME_COMMISSION_PRESETS.map((p) => ({ ...p, tiers: [...p.tiers] })),
      items: [makePlan()],
    };

    const previewData: HrCommissionStatementPreviewResult = {
      legalEntityId: LE_A,
      periodMonth: '2026-12',
      crmUnavailable: true,
      financeUnavailable: true,
      quotaLoaded: false,
      truncated: false,
      fallbackMode: 'manual_batch_only',
      fallbackSuggestions: ['manual_batch'],
      lines: [],
      eligibleCount: 0,
      alreadyAttributedCount: 0,
      skippedUnmappedCount: 0,
      skippedIneligibleCount: 0,
      totalProjectedCommissionVnd: '0',
    };

    const clawbackScanData: HrCommissionClawbackScanResult = {
      legalEntityId: LE_A,
      crmUnavailable: false,
      financeUnavailable: false,
      scannedCount: 5,
      candidates: [
        {
          sourceLineId: LINE_1,
          originalPeriodMonth: '2026-11',
          employeeId: EMP_REP_A,
          employeeName: 'Nguyễn Minh Anh',
          departmentId: DEPT_SALES,
          sourceOrderId: ORDER_1,
          sourceOrderNumber: 'SO-2026-1109',
          originalCommissionAmountVnd: '3000000',
          reason: 'order_cancelled',
          currentOrderStatus: 'cancelled',
          currentSettlementState: 'cancelled',
          suggestedRefundRatioPct: '100',
          suggestedClawbackAmountVnd: '-3000000',
          hasExistingClawback: false,
        },
      ],
    };

    const aiOffBrief: HrCommissionBriefResult = {
      legalEntityId: LE_A,
      periodMonth: '2026-12',
      scope: 'org',
      checks: [
        {
          code: 'unpaid_order_commission_risk',
          severity: 'warn',
          count: 1,
          llmCost: 0,
          summaryVi: '1 dòng hoa hồng thuộc đơn hàng chưa thu đủ công nợ 131.',
          summaryEn: '1 commission line belongs to an unpaid 131 order.',
        },
      ],
      summary: 'Kỳ 2026-12 có 1 cảnh báo công nợ 131 cần kiểm tra trước khi đồng bộ lương.',
      highlights: ['Kiểm tra lại đơn SO-2026-1201 trước khi duyệt.'],
      nextActions: ['Xác nhận thu hồi trước khi bấm Đồng bộ vào bảng lương nháp.'],
      ai: { ok: false, reason: 'off' },
      tainted: true,
      humanApprovalRequired: true,
    };

    const html = wrap(
      <HrSalesCommissionWorkbench
        mode="admin"
        entities={[makeEntity(LE_A, 'Công ty TNHH A', true), makeEntity(LE_B, 'Chi nhánh B', false)]}
        departments={[makeDepartment(DEPT_SALES, 'Kinh doanh B2B')]}
        employees={[makeEmployee(EMP_REP_A, 'Nguyễn Minh Anh'), makeEmployee(EMP_REP_B, 'Trần Thu Hà')]}
        currentUserId={USER_ADMIN}
        currentEmployeeId={EMP_REP_A}
        isSoleOwnerOpc={false}
        initialMonth="2026-12"
        initialPlanDrawerOpen={true}
        initialManualFormOpen={true}
        initialClawbackPanelOpen={true}
        listOverride={listData}
        plansOverride={plansData}
        previewOverride={previewData}
        clawbackScanOverride={clawbackScanData}
        briefOverride={aiOffBrief}
        lockedRunMonthsOverride={new Set([`${LE_A}:2026-12`])}
      />,
      'vi',
    );

    expect(html).toContain('data-testid="hr-sales-commission-workbench"');
    expect(html).toContain('data-testid="hr-commission-entity-select"');
    expect(html).toContain('data-testid="hr-commission-plans-drawer"');
    expect(html).toContain('data-testid="hr-commission-preset-vn_sme_flat_3pct"');
    expect(html).toContain('data-testid="hr-commission-preset-vn_sme_progressive_3tier"');
    expect(html).toContain('data-testid="hr-commission-preset-vn_sme_quota_attainment"');
    expect(html).toContain('data-testid="hr-commission-apps-off-banner"');
    expect(html).toContain('data-testid="hr-commission-manual-form"');
    expect(html).toContain('data-testid="hr-commission-clawback-panel"');
    expect(html).toContain('SO-2026-1109');
    expect(html).toContain('data-testid="hr-commission-clawback-origin-link"');
    expect(html).toContain('data-testid="hr-commission-sync-frozen-hint"');
    expect(html).toContain('data-testid="hr-commission-export-xlsx-btn"');
    expect(html).toContain('data-testid="hr-commission-ly-checks-strip"');
    expect(html).toContain('data-testid="hr-commission-ly-brief-card"');
    expect(html).toContain('data-testid="hr-commission-ly-brief-tainted-badge"');
    expect(html).toContain('data-testid="hr-commission-ly-brief-human-badge"');
    expect(html).toContain('data-testid="hr-commission-ly-brief-ai-fallback"');
    expect(html).toContain('max-md:min-h-11');
    // #1210 Vy-only compliance
    expect(html).not.toMatch(/Hỏi Ly|Ask Ly|trợ lý|assistant/i);

    // When the payroll month is NOT frozen, the self-approval guard hint surfaces on the actor's own draft line.
    const unlockedHtml = wrap(
      <HrSalesCommissionWorkbench
        mode="admin"
        entities={[makeEntity(LE_A, 'Công ty TNHH A', true)]}
        departments={[makeDepartment(DEPT_SALES, 'Kinh doanh B2B')]}
        employees={[makeEmployee(EMP_REP_A, 'Nguyễn Minh Anh'), makeEmployee(EMP_REP_B, 'Trần Thu Hà')]}
        currentUserId={USER_ADMIN}
        currentEmployeeId={EMP_REP_A}
        isSoleOwnerOpc={false}
        initialMonth="2026-12"
        listOverride={listData}
        plansOverride={plansData}
        lockedRunMonthsOverride={new Set()}
      />,
      'vi',
    );
    expect(unlockedHtml).toContain('data-testid="hr-commission-self-approval-blocked-hint"');
  });

  it('enforces strict L1 department-manager isolation in department_self mode on /hr/my', () => {
    const deptData: HrCommissionStatementListResult = {
      legalEntityId: LE_A,
      periodMonth: '2026-12',
      summary: {
        draftCount: 1,
        approvedCount: 0,
        rejectedCount: 0,
        cancelledCount: 0,
        syncedCount: 0,
        unsyncedApprovedCount: 0,
        eligibleRevenueVnd: '150000000',
        grossCommissionVnd: '3000000',
        totalClawbackVnd: '0',
        rawNetVnd: '3000000',
        payableCommissionVnd: '3000000',
        carryoverClawbackVnd: '0',
        art102FloorApplied: false,
      },
      items: [makeLine({ id: LINE_1, employeeId: EMP_REP_A, createdBy: USER_ADMIN, status: 'draft' })],
    };

    const html = wrap(
      <HrSalesCommissionWorkbench
        mode="department_self"
        currentUserId={USER_MANAGER}
        currentEmployeeId={EMP_REP_B}
        isSoleOwnerOpc={false}
        initialMonth="2026-12"
        listOverride={deptData}
      />,
      'vi',
    );

    expect(html).toContain('data-testid="hr-department-commission-workbench"');
    expect(html).toContain('data-testid="hr-commission-department-scope-badge"');
    expect(html).toContain('data-testid="hr-commission-approve-btn"');
    expect(html).toContain('data-testid="hr-commission-reject-btn"');
    expect(html).toContain('data-testid="hr-commission-ly-checks-strip"');
    expect(html).toContain('data-testid="hr-commission-ly-brief-btn"');

    // Admin-only & salary/payroll controls MUST NOT render in L1 department manager mode
    expect(html).not.toContain('data-testid="hr-commission-plans-toggle"');
    expect(html).not.toContain('data-testid="hr-commission-manual-toggle"');
    expect(html).not.toContain('data-testid="hr-commission-clawback-scan-btn"');
    expect(html).not.toContain('data-testid="hr-commission-export-xlsx-btn"');
    expect(html).not.toContain('data-testid="hr-commission-attribution-bar"');
    expect(html).not.toContain('data-testid="hr-commission-payroll-sync-bar"');
    expect(html).not.toContain('data-testid="hr-commission-cancel-btn"');
    expect(html).not.toContain('BHXH');
    expect(html).not.toContain('Thuế TNCN');
  });

  it('routes VyTasksRail watches and deep-link query params for commission-pending-approval and commission-clawback-review', () => {
    const ownerPending: HrActionFeedItem = {
      id: 'commission-pending-approval',
      category: 'commission_pending_approval',
      bucket: 'attention',
      count: 4,
      dueDate: null,
      daysRemaining: null,
      href: '/hr/employees',
      tabHint: 'commissions',
      severity: 'warn',
    };
    const deptPending: HrActionFeedItem = {
      ...ownerPending,
      href: '/hr/my',
    };
    const clawbackWatch: HrActionFeedItem = {
      id: 'commission-clawback-review',
      category: 'commission_clawback_review',
      bucket: 'attention',
      count: 2,
      dueDate: null,
      daysRemaining: null,
      href: '/hr/employees',
      tabHint: 'commissions',
      severity: 'warn',
    };

    expect(hrWatchStatus(ownerPending)).toBe('needsInput');
    expect(hrWatchStatus(clawbackWatch)).toBe('needsInput');

    expect(hrWatchHref(ownerPending)).toBe('/hr/employees?tab=approvals&section=commissions');
    expect(hrWatchHref(deptPending)).toBe('/hr/my?tab=commissions');
    expect(hrWatchHref(clawbackWatch)).toBe('/hr/employees?tab=approvals&section=commissions');
    expect(hrWatchHref({ href: '//evil.example/hr', tabHint: 'commissions' })).toBeNull();

    const tasks = hrWatchesToTasks([ownerPending, deptPending, clawbackWatch], WATCH_LABELS);
    expect(tasks).toHaveLength(3);
    expect(tasks[0]).toMatchObject({
      id: `${HR_WATCH_ID_PREFIX}commission-pending-approval`,
      status: 'needsInput',
      href: '/hr/employees?tab=approvals&section=commissions',
      owner: 'Ly',
    });
    expect(tasks[1]).toMatchObject({
      status: 'needsInput',
      href: '/hr/my?tab=commissions',
    });
    expect(tasks[2]).toMatchObject({
      id: `${HR_WATCH_ID_PREFIX}commission-clawback-review`,
      status: 'needsInput',
      href: '/hr/employees?tab=approvals&section=commissions',
      owner: 'Ly',
    });

    expect(resolveEmployeesTabParam('?tab=approvals&section=commissions')).toBe('approvals');
    expect(resolveEmployeesTabParam('?tab=commissions')).toBe('approvals');
    expect(readsCommissionsSection('?tab=approvals&section=commissions')).toBe(true);
    expect(readsCommissionsSection('?tab=commissions')).toBe(true);
    expect(readsCommissionsSection('?tab=approvals')).toBe(false);
    expect(resolveHrMyTabParam('?tab=commissions')).toBe('pay');
  });

  it('guards clawback candidate submission against stale period-month mismatches and invalid refund ratios', () => {
    expect(isClawbackScanValidForPeriod('2026-12', '2026-12')).toBe(true);
    expect(isClawbackScanValidForPeriod('2026-12', ' 2026-12 ')).toBe(true);
    expect(isClawbackScanValidForPeriod('2026-11', '2026-12')).toBe(false);
    expect(isClawbackScanValidForPeriod(null, '2026-12')).toBe(false);
    expect(isClawbackScanValidForPeriod('2026-12', '2026-1')).toBe(false);
    expect(isClawbackScanValidForPeriod('2026-12', '')).toBe(false);

    const candidates: HrCommissionClawbackScanResult['candidates'] = [
      {
        sourceLineId: LINE_1,
        originalPeriodMonth: '2026-11',
        employeeId: EMP_REP_A,
        employeeName: 'Nguyen Van A',
        departmentId: DEPT_SALES,
        sourceOrderId: ORDER_1,
        sourceOrderNumber: 'SO-2026-001',
        originalCommissionAmountVnd: '6000000',
        reason: 'order_cancelled',
        currentOrderStatus: 'cancelled',
        currentSettlementState: 'cancelled',
        suggestedRefundRatioPct: '100',
        suggestedClawbackAmountVnd: '-6000000',
        hasExistingClawback: false,
      },
    ];

    expect(
      parseClawbackDraftItems(candidates, { [LINE_1]: true }, { [LINE_1]: '50.5' }, { [LINE_1]: ' Partial refund ' }),
    ).toEqual({
      ok: true,
      items: [{ sourceLineId: LINE_1, refundRatioPct: '50.5', note: 'Partial refund' }],
    });
    expect(
      parseClawbackDraftItems(candidates, { [LINE_1]: true }, { [LINE_1]: '150' }, {}),
    ).toEqual({ ok: false, errorCode: 'invalidRefundRatio', invalidSourceLineId: LINE_1 });
    expect(
      parseClawbackDraftItems(candidates, { [LINE_1]: true }, { [LINE_1]: 'abc' }, {}),
    ).toEqual({ ok: false, errorCode: 'invalidRefundRatio', invalidSourceLineId: LINE_1 });
    expect(
      parseClawbackDraftItems(candidates, { [LINE_1]: true }, { [LINE_1]: '0' }, {}),
    ).toEqual({ ok: false, errorCode: 'invalidRefundRatio', invalidSourceLineId: LINE_1 });
    expect(
      parseClawbackDraftItems(candidates, { [LINE_1]: true }, { [LINE_1]: '-10' }, {}),
    ).toEqual({ ok: false, errorCode: 'invalidRefundRatio', invalidSourceLineId: LINE_1 });
    expect(
      parseClawbackDraftItems(candidates, { [LINE_1]: false }, { [LINE_1]: 'invalid' }, {}),
    ).toEqual({ ok: true, items: [] });
  });

  it('maintains strict VI/EN i18n key & placeholder parity, zero em/en dashes, and #1210 Vy-only compliance', () => {
    const pairs = [
      ['hrMy.stage39c', viMessages.hrMy.stage39c, enMessages.hrMy.stage39c],
      [
        'hrEmployees.stage39cCommissions',
        viMessages.hrEmployees.stage39cCommissions,
        enMessages.hrEmployees.stage39cCommissions,
      ],
    ] as const;

    for (const [ns, viObj, enObj] of pairs) {
      const viFlat = collectStrings(viObj);
      const enFlat = collectStrings(enObj);
      expect(Object.keys(viFlat).sort(), `${ns} keys`).toEqual(Object.keys(enFlat).sort());
      for (const key of Object.keys(viFlat)) {
        const viVal = viFlat[key] ?? '';
        const enVal = enFlat[key] ?? '';
        expect(viVal.length, `${ns}.${key} vi non-empty`).toBeGreaterThan(0);
        expect(enVal.length, `${ns}.${key} en non-empty`).toBeGreaterThan(0);
        expect(placeholdersOf(viVal), `${ns}.${key} placeholders`).toEqual(placeholdersOf(enVal));
        expect(viVal, `${ns}.${key} vi dashes`).not.toMatch(/\u2013|\u2014/);
        expect(enVal, `${ns}.${key} en dashes`).not.toMatch(/\u2013|\u2014/);
        expect(viVal, `${ns}.${key} vi hardcoded coworker`).not.toMatch(/\b(Ly|Vy)\b/);
        expect(enVal, `${ns}.${key} en hardcoded coworker`).not.toMatch(/\b(Ly|Vy)\b/);
        expect(viVal, `${ns}.${key} vi #1210`).not.toMatch(/Hỏi \{finance\}|trợ lý/i);
        expect(enVal, `${ns}.${key} en #1210`).not.toMatch(/Ask \{finance\}|assistant/i);
      }
    }
  });
});
