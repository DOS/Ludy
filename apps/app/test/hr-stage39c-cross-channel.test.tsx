// SPDX-License-Identifier: AGPL-3.0-only
// Stage 39C Slice 5 (S39C-5, #10859): Web cross-channel verification suite covering:
//   - Zero-setup defaults (3 VN SME presets, single-entity selector hiding, rep auto-hide when unused)
//   - Strict rep self-service isolation & L1 department-manager UI isolation (0 plan/payroll RPCs,
//     fail-closed on 403, anti-self-approval guardrails, zero salary/BHXH/PIT exposure)
//   - Graceful apps_off fallbacks (confirmed_order_only, manual_batch_only) & frozen payroll month guard
//   - AI-off parity (3 deterministic Ly checks llmCost: 0 + deterministic brief tainted: true /
//     humanApprovalRequired: true) & strict #1210 Vy-only compliance (zero "Hoi Ly" / "Ask Ly" /
//     coworker chat drawers)
//   - Interactive VyTasksRail watch routing (commission-pending-approval, commission-clawback-review)
//     to validated /hr/employees?... and /hr/my?... paths + viewer 403 fail-closed
//   - Strict vi/en i18n key + placeholder parity, full Vietnamese diacritics, zero em/en dashes
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrActionFeedItem,
  HrCommissionBriefResult,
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
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const LE_A = '00000000-0000-7000-8000-000000039c01';
const LE_B = '00000000-0000-7000-8000-000000039c02';
const DEPT_SALES_ID = '00000000-0000-7000-8000-000000039c11';
const EMP_REP_A = '00000000-0000-7000-8000-000000039c21';
const EMP_REP_B = '00000000-0000-7000-8000-000000039c22';
const USER_ADMIN = '00000000-0000-7000-8000-000000039c31';
const USER_MANAGER = '00000000-0000-7000-8000-000000039c32';
const PLAN_ID = '00000000-0000-7000-8000-000000039c41';
const LINE_1 = '00000000-0000-7000-8000-000000039c51';
const LINE_2 = '00000000-0000-7000-8000-000000039c52';
const LINE_CLAWBACK = '00000000-0000-7000-8000-000000039c53';
const ORDER_1 = '00000000-0000-7000-8000-000000039c61';
const DEAL_1 = '00000000-0000-7000-8000-000000039c71';
const RUN_ID = '00000000-0000-7000-8000-000000039c81';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  modules: ['kernel', 'crm', 'finance', 'hr'] as string[],
  search: {} as Record<string, unknown>,
  desktop: true,
  canUseVy: true,
  navigated: [] as Array<{ to?: string; href?: string; params?: Record<string, string>; search?: unknown }>,
  queriedKeys: [] as string[],
  hrActionFeed: { items: [] as HrActionFeedItem[] } as { items: HrActionFeedItem[] } | null,
  selfCommissionResponse: null as HrSelfCommissionStatementListResult | Error | null,
  commissionListResponse: null as HrCommissionStatementListResult | Error | null,
  tasksList: [] as Array<{ id: string; title: string; status: string; createdAt?: string }>,
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'hoa-mai' }),
    useSearch: () => state.search,
    useNavigate: () => (opts: { to?: string; href?: string; params?: Record<string, string>; search?: unknown }) => {
      state.navigated.push(opts);
    },
    Link: ({
      children,
      to,
      params,
      search,
      hash,
      className,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      search?: Record<string, string>;
      hash?: string;
      className?: string;
      [k: string]: unknown;
    }) => {
      const base = to.replace(/\$(\w+)/g, (_m, name: string) => params?.[name] ?? '');
      const entries = search ? Object.entries(search).filter(([, v]) => v !== undefined && v !== '') : [];
      const query = entries.length > 0 ? `?${new URLSearchParams(entries).toString()}` : '';
      return createElement('a', { href: `${base}${query}${hash ? `#${hash}` : ''}`, className, ...rest }, children);
    },
  };
});

vi.mock('../src/lib/media.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/media.ts')>();
  return {
    ...actual,
    useMediaQuery: (query: string) => (query === '(min-width: 64rem)' ? state.desktop : actual.useMediaQuery(query)),
  };
});

vi.mock('../src/lib/permissions.ts', () => ({
  useOrgPermissions: () => ({ orgDetail: { isSuccess: true }, canUseVy: state.canUseVy }),
}));

vi.mock('../src/lib/org-modules.ts', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  installedModules: () => state.modules,
  useModulesVersion: () => 0,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: state.modules, mailEnabled: true }),
}));

vi.mock('../src/lib/http-fetch.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/http-fetch.ts')>();
  return {
    ...actual,
    getCurrentOrg: () => 'hoa-mai',
  };
});

vi.mock('../src/lib/coworker-chat.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/coworker-chat.ts')>();
  return {
    ...actual,
    listCoworkers: vi.fn(async () => ({
      enabled: true,
      coworkers: [
        {
          id: 'ent-gm',
          coworkerKey: 'gm' as const,
          status: 'active' as const,
          externalAgentId: 'ext-gm',
          externalGrantId: 'grant-gm',
          updatedAt: '2026-12-20T00:00:00Z',
          updatedBy: null,
        },
      ],
    })),
    listThreads: vi.fn(async () => ({ threads: [] })),
    listEvents: vi.fn(async () => ({ events: [] })),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => {
            const queryKey = options?.input === undefined ? path : [...path, options.input];
            return {
              queryKey,
              queryFn: () => {
                const key = path.join('.');
                state.queriedKeys.push(key);
                if (key === 'me.get') {
                  return Promise.resolve({ orgs: [{ slug: 'hoa-mai', orgId: 'org-hoa-mai' }] });
                }
                if (key === 'ai.meter') {
                  return Promise.resolve({
                    aiOn: true,
                    percent: 10,
                    state: 'ok',
                    scope: 'org',
                    resetAt: '2026-12-31T00:00:00Z',
                    used: 10,
                    limit: 100,
                    remaining: 90,
                  });
                }
                if (key === 'hr.today.actionFeed') {
                  if (state.hrActionFeed === null) {
                    return Promise.reject(Object.assign(new Error('Forbidden'), { status: 403 }));
                  }
                  return Promise.resolve({
                    asOfDate: '2026-12-20',
                    windowDays: 30,
                    legalEntityId: LE_A,
                    llmCost: 0,
                    bucketCounts: {
                      total: state.hrActionFeed.items.length,
                      overdue: 0,
                      within_7d: 0,
                      days_8_15: 0,
                      days_16_30: 0,
                      attention: state.hrActionFeed.items.length,
                    },
                    items: state.hrActionFeed.items,
                    weeklyBrief: [],
                  });
                }
                if (key === 'hr.self.commission.statement.list') {
                  if (state.selfCommissionResponse instanceof Error) {
                    return Promise.reject(state.selfCommissionResponse);
                  }
                  if (state.selfCommissionResponse) {
                    return Promise.resolve(state.selfCommissionResponse);
                  }
                  return Promise.reject(Object.assign(new Error('Forbidden'), { status: 403 }));
                }
                if (key === 'hr.commission.statement.list') {
                  if (state.commissionListResponse instanceof Error) {
                    return Promise.reject(state.commissionListResponse);
                  }
                  if (state.commissionListResponse) {
                    return Promise.resolve(state.commissionListResponse);
                  }
                  return Promise.reject(
                    Object.assign(new Error('Forbidden'), {
                      status: 403,
                      data: { code: 'HR_COMMISSION_DEPARTMENT_FORBIDDEN' },
                    }),
                  );
                }
                if (key === 'tasks.list') {
                  return Promise.resolve(state.tasksList);
                }
                return Promise.reject(new Error(`unmocked query ${key}`));
              },
            };
          };
        }
        if (prop === 'mutationOptions') {
          return () => ({ mutationFn: vi.fn() });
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
    queryClient: state.qc,
    apiFetch: vi.fn(),
    clientForOrg: () => ({}),
    getCurrentOrg: () => 'hoa-mai',
    takeOrgLeftNotice: () => null,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
  };
});

// Bootstrap a scoped DOM once so react-dom/client evaluates safely under Node.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const {
  HrSelfCommissionStatementCard,
  shouldHideSelfCommissionCard,
} = await import('../src/components/hr-self-commission-card.tsx');
const {
  HrSalesCommissionWorkbench,
  canApproveCommissionLine,
  commissionErrorKey,
  computeDeterministicCommissionFlags,
  extractCommissionErrorCode,
} = await import('../src/components/hr-sales-commission-workbench.tsx');
const {
  readsCommissionsSection,
  resolveEmployeesTabParam,
} = await import('../src/routes/hr-employees.tsx');
const { resolveHrMyTabParam } = await import('../src/routes/hr-my.tsx');
const { hrWatchHref, hrWatchStatus, hrWatchesToTasks, safeHrHref } = await import(
  '../src/lib/vy-hr-watches.ts'
);
const { VyWorkspacePage } = await import('../src/routes/vy-workspace.tsx');

const APP_ROOT = join(import.meta.dirname, '..');

const STAGE_39C_WEB_FILES = [
  'src/components/hr-self-commission-card.tsx',
  'src/components/hr-sales-commission-workbench.tsx',
  'src/components/hr-action-feed-panel.tsx',
  'src/lib/vy-hr-watches.ts',
  'src/routes/hr-employees.tsx',
  'src/routes/hr-my.tsx',
] as const;

const VI_DIACRITIC_RE =
  /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;
const ASCII_STRIPPED_VI_RE =
  /\b(hoa hong|sao ke|thu hoi|dong bo|bang luong|chi tieu|nhan vien|quan ly|duyet|cong no)\b/i;

function stripJsComments(source: string): string {
  return source.replace(
    /("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    (_match, stringLiteral: string | undefined) => stringLiteral ?? '',
  );
}

function collectLeafStrings(
  obj: unknown,
  prefix = '',
  out = new Map<string, string>(),
): Map<string, string> {
  if (typeof obj === 'string') {
    out.set(prefix, obj);
    return out;
  }
  if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      const next = prefix ? `${prefix}.${k}` : k;
      collectLeafStrings(v, next, out);
    }
  }
  return out;
}

function extractPlaceholders(text: string): string[] {
  return [...new Set([...text.matchAll(/\{([a-zA-Z0-9_]+)(?=\s*[,}])/g)].map((m) => m[1]!))].sort();
}

function renderHtml(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={state.qc}>
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>,
  );
}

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
    departmentId: DEPT_SALES_ID,
    departmentName: 'Kinh doanh Miền Nam',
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
    code: 'KD-MN',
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
    departmentId: DEPT_SALES_ID,
    departmentName: 'Kinh doanh Miền Nam',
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

describe('HR Stage 39C S39C-5 Web cross-channel verification (#10859)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.qc.clear();
    state.modules = ['kernel', 'crm', 'finance', 'hr'];
    state.search = {};
    state.desktop = true;
    state.canUseVy = true;
    state.navigated = [];
    state.queriedKeys = [];
    state.hrActionFeed = { items: [] };
    state.selfCommissionResponse = null;
    state.commissionListResponse = null;
    state.tasksList = [];
    setActiveLocale('vi');
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('enforces zero-setup defaults: rep auto-hide when unused, single-entity hiding, and 3 VN SME presets in VI and EN', () => {
    const emptySelf: HrSelfCommissionStatementListResult = {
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
    expect(shouldHideSelfCommissionCard(emptySelf, false, false)).toBe(true);
    expect(shouldHideSelfCommissionCard(emptySelf, false, true)).toBe(false);
    expect(shouldHideSelfCommissionCard(undefined, true, false)).toBe(false);
    expect(renderHtml(<HrSelfCommissionStatementCard dataOverride={emptySelf} />, 'vi')).toBe('');
    expect(renderHtml(<HrSelfCommissionStatementCard dataOverride={emptySelf} />, 'en')).toBe('');

    const defaultPlans: HrCommissionPlanListResult = {
      legalEntityId: LE_A,
      usingDefaults: true,
      presets: VN_SME_COMMISSION_PRESETS.map((p) => ({ ...p, tiers: [...p.tiers] })),
      items: [],
    };
    const emptyList: HrCommissionStatementListResult = {
      legalEntityId: LE_A,
      periodMonth: '2026-12',
      summary: emptySelf.summary,
      items: [],
    };

    for (const locale of ['vi', 'en'] as const) {
      const singleEntityHtml = renderHtml(
        <HrSalesCommissionWorkbench
          mode="admin"
          entities={[makeEntity(LE_A, 'Công ty TNHH Hoa Mai', true)]}
          departments={[makeDepartment(DEPT_SALES_ID, 'Kinh doanh Miền Nam')]}
          employees={[makeEmployee(EMP_REP_A, 'Nguyễn Minh Anh')]}
          initialMonth="2026-12"
          initialPlanDrawerOpen={true}
          listOverride={emptyList}
          plansOverride={defaultPlans}
          lockedRunMonthsOverride={new Set()}
        />,
        locale,
      );
      expect(singleEntityHtml).toContain('data-testid="hr-commission-plans-drawer"');
      expect(singleEntityHtml).toContain('data-testid="hr-commission-preset-vn_sme_flat_3pct"');
      expect(singleEntityHtml).toContain('data-testid="hr-commission-preset-vn_sme_progressive_3tier"');
      expect(singleEntityHtml).toContain('data-testid="hr-commission-preset-vn_sme_quota_attainment"');
      // Single-entity org hides legal-entity switcher for zero-setup simplicity
      expect(singleEntityHtml).not.toContain('data-testid="hr-commission-entity-select"');
    }

    const multiEntityHtml = renderHtml(
      <HrSalesCommissionWorkbench
        mode="admin"
        entities={[
          makeEntity(LE_A, 'Công ty TNHH Hoa Mai', true),
          makeEntity(LE_B, 'Chi nhánh Hà Nội', false),
        ]}
        initialMonth="2026-12"
        listOverride={emptyList}
        plansOverride={defaultPlans}
        lockedRunMonthsOverride={new Set()}
      />,
      'vi',
    );
    expect(multiEntityHtml).toContain('data-testid="hr-commission-entity-select"');
  });

  it('enforces strict rep self-service and L1 department-manager UI isolation with zero plan/payroll RPCs and 403 fail-closed', async () => {
    const repSelfData: HrSelfCommissionStatementListResult = {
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

    // Interactive DOM mount for rep self-service card: queries ONLY hr.self.commission.statement.list
    state.selfCommissionResponse = repSelfData;
    const repBody = domHarness.installScopedDom();
    const repContainer = new FakeDomNode(1, 'div');
    repBody.appendChild(repContainer);
    const repRoot = createRoot(repContainer as unknown as Element);
    domHarness.setMountedRoot(repRoot);

    await act(async () => {
      repRoot.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <HrSelfCommissionStatementCard initialMonth="2026-12" />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    for (let i = 0; i < 20; i += 1) {
      if (repContainer.querySelector('#hr-self-commission-card') !== null) break;
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(repContainer.querySelector('#hr-self-commission-card')).not.toBeNull();
    expect(state.queriedKeys).toContain('hr.self.commission.statement.list');
    expect(state.queriedKeys).not.toContain('hr.commission.statement.list');
    expect(state.queriedKeys).not.toContain('hr.commission.plan.list');
    expect(state.queriedKeys).not.toContain('hr.payroll.runs.list');

    const repHtml = renderHtml(<HrSelfCommissionStatementCard dataOverride={repSelfData} />, 'vi');
    expect(repHtml).toContain('data-testid="hr-self-commission-tier-breakdown"');
    expect(repHtml).toContain('data-testid="hr-self-commission-art102-carryover"');
    expect(repHtml).toContain('data-testid="hr-self-commission-synced-badge"');
    expect(repHtml).not.toContain('BHXH');
    expect(repHtml).not.toContain('Thuế TNCN');

    await domHarness.teardownScopedDom();
    state.qc.clear();
    state.queriedKeys = [];

    // Interactive DOM mount for L1 department manager in department_self mode:
    // queries ONLY hr.commission.statement.list (0 plan.list, 0 payroll.runs.list)
    const deptList: HrCommissionStatementListResult = {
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
        grossCommissionVnd: '6000000',
        totalClawbackVnd: '0',
        rawNetVnd: '6000000',
        payableCommissionVnd: '6000000',
        carryoverClawbackVnd: '0',
        art102FloorApplied: false,
      },
      items: [makeLine({ id: LINE_1, employeeId: EMP_REP_A, createdBy: USER_ADMIN, status: 'draft' })],
    };
    state.commissionListResponse = deptList;

    const mgrBody = domHarness.installScopedDom();
    const mgrContainer = new FakeDomNode(1, 'div');
    mgrBody.appendChild(mgrContainer);
    const mgrRoot = createRoot(mgrContainer as unknown as Element);
    domHarness.setMountedRoot(mgrRoot);

    await act(async () => {
      mgrRoot.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <HrSalesCommissionWorkbench
              mode="department_self"
              currentUserId={USER_MANAGER}
              currentEmployeeId={EMP_REP_B}
              initialMonth="2026-12"
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    for (let i = 0; i < 20; i += 1) {
      if (mgrContainer.querySelector('#hr-department-commission-workbench') !== null) break;
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(mgrContainer.querySelector('#hr-department-commission-workbench')).not.toBeNull();
    expect(state.queriedKeys).toContain('hr.commission.statement.list');
    expect(state.queriedKeys).not.toContain('hr.commission.plan.list');
    expect(state.queriedKeys).not.toContain('hr.payroll.runs.list');

    for (const locale of ['vi', 'en'] as const) {
      const deptHtml = renderHtml(
        <HrSalesCommissionWorkbench
          mode="department_self"
          currentUserId={USER_MANAGER}
          currentEmployeeId={EMP_REP_B}
          initialMonth="2026-12"
          listOverride={deptList}
        />,
        locale,
      );
      expect(deptHtml).toContain('data-testid="hr-department-commission-workbench"');
      expect(deptHtml).toContain('data-testid="hr-commission-approve-btn"');
      expect(deptHtml).toContain('data-testid="hr-commission-reject-btn"');
      expect(deptHtml).not.toContain('data-testid="hr-commission-plans-toggle"');
      expect(deptHtml).not.toContain('data-testid="hr-commission-manual-toggle"');
      expect(deptHtml).not.toContain('data-testid="hr-commission-clawback-scan-btn"');
      expect(deptHtml).not.toContain('data-testid="hr-commission-export-xlsx-btn"');
      expect(deptHtml).not.toContain('data-testid="hr-commission-payroll-sync-bar"');
      expect(deptHtml).not.toContain('BHXH');
      expect(deptHtml).not.toContain('Thuế TNCN');
    }

    // Non-manager receiving 403 in department_self mode fails closed with empty render
    await domHarness.teardownScopedDom();
    state.qc.clear();
    state.queriedKeys = [];
    state.commissionListResponse = null; // returns 403 HR_COMMISSION_DEPARTMENT_FORBIDDEN

    const deniedBody = domHarness.installScopedDom();
    const deniedContainer = new FakeDomNode(1, 'div');
    deniedBody.appendChild(deniedContainer);
    const deniedRoot = createRoot(deniedContainer as unknown as Element);
    domHarness.setMountedRoot(deniedRoot);

    await act(async () => {
      deniedRoot.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <HrSalesCommissionWorkbench mode="department_self" initialMonth="2026-12" />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    for (let i = 0; i < 20; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(deniedContainer.querySelector('#hr-department-commission-workbench')).toBeNull();
    expect(state.queriedKeys).not.toContain('hr.commission.plan.list');
    expect(state.queriedKeys).not.toContain('hr.payroll.runs.list');

    // Anti-self-approval guardrails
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
  });

  it('enforces apps_off manual batch and confirmed-order fallbacks, frozen payroll lock, and domain error mappings', () => {
    const baseList: HrCommissionStatementListResult = {
      legalEntityId: LE_A,
      periodMonth: '2026-12',
      summary: {
        draftCount: 1,
        approvedCount: 1,
        rejectedCount: 0,
        cancelledCount: 0,
        syncedCount: 0,
        unsyncedApprovedCount: 1,
        eligibleRevenueVnd: '150000000',
        grossCommissionVnd: '6000000',
        totalClawbackVnd: '0',
        rawNetVnd: '6000000',
        payableCommissionVnd: '6000000',
        carryoverClawbackVnd: '0',
        art102FloorApplied: false,
      },
      items: [makeLine({ id: LINE_1, status: 'approved' })],
    };
    const plans: HrCommissionPlanListResult = {
      legalEntityId: LE_A,
      usingDefaults: false,
      presets: VN_SME_COMMISSION_PRESETS.map((p) => ({ ...p, tiers: [...p.tiers] })),
      items: [makePlan()],
    };

    const financeOffPreview: HrCommissionStatementPreviewResult = {
      legalEntityId: LE_A,
      periodMonth: '2026-12',
      crmUnavailable: false,
      financeUnavailable: true,
      quotaLoaded: false,
      truncated: false,
      fallbackMode: 'confirmed_order_only',
      fallbackSuggestions: ['confirmed_order', 'manual_batch'],
      lines: [],
      eligibleCount: 0,
      alreadyAttributedCount: 0,
      skippedUnmappedCount: 0,
      skippedIneligibleCount: 0,
      totalProjectedCommissionVnd: '0',
    };
    const financeOffHtml = renderHtml(
      <HrSalesCommissionWorkbench
        mode="admin"
        entities={[makeEntity(LE_A, 'Công ty Hoa Mai', true)]}
        initialMonth="2026-12"
        listOverride={baseList}
        plansOverride={plans}
        previewOverride={financeOffPreview}
        lockedRunMonthsOverride={new Set()}
      />,
      'vi',
    );
    expect(financeOffHtml).toContain('data-testid="hr-commission-apps-off-banner"');

    const manualOffPreview: HrCommissionStatementPreviewResult = {
      ...financeOffPreview,
      crmUnavailable: true,
      fallbackMode: 'manual_batch_only',
      fallbackSuggestions: ['manual_batch'],
    };
    const manualOffHtml = renderHtml(
      <HrSalesCommissionWorkbench
        mode="admin"
        entities={[makeEntity(LE_A, 'Công ty Hoa Mai', true)]}
        employees={[makeEmployee(EMP_REP_A, 'Nguyễn Minh Anh')]}
        initialMonth="2026-12"
        initialManualFormOpen={true}
        listOverride={baseList}
        plansOverride={plans}
        previewOverride={manualOffPreview}
        lockedRunMonthsOverride={new Set([`${LE_A}:2026-12`])}
      />,
      'vi',
    );
    expect(manualOffHtml).toContain('data-testid="hr-commission-apps-off-banner"');
    expect(manualOffHtml).toContain('data-testid="hr-commission-manual-form"');
    expect(manualOffHtml).toContain('data-testid="hr-commission-period-locked-badge"');
    expect(manualOffHtml).toContain('data-testid="hr-commission-sync-frozen-hint"');

    expect(extractCommissionErrorCode({ data: { code: 'HR_RUN_NOT_DRAFT' } })).toBe('HR_RUN_NOT_DRAFT');
    expect(commissionErrorKey('HR_RUN_NOT_DRAFT')).toBe('runNotDraft');
    expect(commissionErrorKey('HR_SELF_APPROVAL_BLOCKED')).toBe('selfApprovalBlocked');
    expect(commissionErrorKey('HR_COMMISSION_LATER_LINE_EXISTS')).toBe('laterLineExists');
    expect(commissionErrorKey('HR_COMMISSION_DEPARTMENT_FORBIDDEN')).toBe('departmentForbidden');
    expect(commissionErrorKey('HR_COMMISSION_DUPLICATE_LINE')).toBe('duplicateLine');
    expect(commissionErrorKey('HR_COMMISSION_CLAWBACK_SOURCE_INVALID')).toBe('clawbackSourceInvalid');
    expect(commissionErrorKey('HR_COMMISSION_ATTRIBUTION_TRUNCATED')).toBe('attributionTruncated');
  });

  it('enforces AI-off parity, deterministic 3-check strip, and strict Vy-only #1210 compliance across Stage 39C Web surfaces', () => {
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
    expect(flags.clawbackOrDuplicateCount).toBe(3);
    expect(flags.marginSpikeFlagged).toBe(true);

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
        {
          code: 'duplicate_or_cancelled_order_clawback',
          severity: 'warn',
          count: 1,
          llmCost: 0,
          summaryVi: '1 đơn hủy hoặc dòng trùng cần rà soát thu hồi.',
          summaryEn: '1 cancelled or duplicate order needs clawback review.',
        },
        {
          code: 'commission_pool_margin_spike',
          severity: 'warn',
          count: 1,
          llmCost: 0,
          summaryVi: 'Quỹ hoa hồng tăng bất thường so với trung bình 3 tháng.',
          summaryEn: 'Commission pool spiked above the 3-month baseline.',
        },
      ],
      summary: 'Kỳ 2026-12 có 3 cảnh báo xác định cần quản lý rà soát trước khi đồng bộ bảng lương.',
      highlights: ['E1 với O1 có cảnh báo chưa thu tiền 131.'],
      nextActions: ['Kiểm tra công nợ 131 và xác nhận thu hồi trước khi đồng bộ.'],
      ai: { ok: false, reason: 'off' },
      tainted: true,
      humanApprovalRequired: true,
    };

    const workbenchVi = renderHtml(
      <HrSalesCommissionWorkbench
        mode="admin"
        entities={[makeEntity(LE_A, 'Công ty Hoa Mai', true)]}
        initialMonth="2026-12"
        listOverride={{
          legalEntityId: LE_A,
          periodMonth: '2026-12',
          summary: {
            draftCount: 3,
            approvedCount: 0,
            rejectedCount: 0,
            cancelledCount: 0,
            syncedCount: 0,
            unsyncedApprovedCount: 0,
            eligibleRevenueVnd: '20000000',
            grossCommissionVnd: '6000000',
            totalClawbackVnd: '-1000000',
            rawNetVnd: '5000000',
            payableCommissionVnd: '5000000',
            carryoverClawbackVnd: '0',
            art102FloorApplied: false,
          },
          items: [unpaidLine, dupLine, clawbackDraft],
        }}
        plansOverride={{
          legalEntityId: LE_A,
          usingDefaults: false,
          presets: VN_SME_COMMISSION_PRESETS.map((p) => ({ ...p, tiers: [...p.tiers] })),
          items: [makePlan()],
        }}
        briefOverride={aiOffBrief}
        lockedRunMonthsOverride={new Set()}
      />,
      'vi',
    );

    expect(workbenchVi).toContain('data-testid="hr-commission-ly-checks-strip"');
    expect(workbenchVi).toContain('data-testid="hr-commission-ly-brief-card"');
    expect(workbenchVi).toContain('data-testid="hr-commission-ly-brief-tainted-badge"');
    expect(workbenchVi).toContain('data-testid="hr-commission-ly-brief-human-badge"');
    expect(workbenchVi).toContain('data-testid="hr-commission-ly-brief-ai-fallback"');
    expect(workbenchVi).not.toMatch(/Hỏi Ly|Ask Ly|trợ lý Ly|assistant Ly|chatbot/i);
    expect(workbenchVi).not.toMatch(/coworker-chat-drawer|ly-chat-drawer|chat-switcher/i);

    for (const rel of STAGE_39C_WEB_FILES) {
      const codeOnly = stripJsComments(readFileSync(join(APP_ROOT, rel), 'utf8'));
      expect(codeOnly, `${rel} must not contain Hoi Ly / Ask Ly / chatbot (#1210)`).not.toMatch(
        /Hỏi Ly|Ask Ly|trợ lý Ly|assistant Ly|coworker-chat-drawer|ly-chat-drawer/i,
      );
      expect(codeOnly, `${rel} must not contain Unicode em/en dashes`).not.toMatch(/[\u2014\u2013]/);
    }
  });

  it('routes commission-pending-approval and commission-clawback-review watches in VyTasksRail with 1-click navigation and viewer fail-closed', async () => {
    const ownerPendingWatch: HrActionFeedItem = {
      id: 'commission-pending-approval',
      category: 'commission_pending_approval',
      bucket: 'attention',
      count: 3,
      dueDate: null,
      daysRemaining: null,
      severity: 'warn',
      href: '/hr/employees',
      tabHint: 'commissions',
    };
    const ownerClawbackWatch: HrActionFeedItem = {
      id: 'commission-clawback-review',
      category: 'commission_clawback_review',
      bucket: 'attention',
      count: 1,
      dueDate: null,
      daysRemaining: null,
      severity: 'warn',
      href: '/hr/employees',
      tabHint: 'commissions',
    };
    const mgrPendingWatch: HrActionFeedItem = {
      ...ownerPendingWatch,
      href: '/hr/my',
    };

    expect(hrWatchStatus(ownerPendingWatch)).toBe('needsInput');
    expect(hrWatchStatus(ownerClawbackWatch)).toBe('needsInput');
    expect(hrWatchHref(ownerPendingWatch)).toBe('/hr/employees?tab=approvals&section=commissions');
    expect(hrWatchHref(ownerClawbackWatch)).toBe('/hr/employees?tab=approvals&section=commissions');
    expect(hrWatchHref(mgrPendingWatch)).toBe('/hr/my?tab=commissions');
    expect(resolveEmployeesTabParam('?tab=commissions')).toBe('approvals');
    expect(readsCommissionsSection('?tab=approvals&section=commissions')).toBe(true);
    expect(resolveHrMyTabParam('?tab=commissions')).toBe('pay');
    expect(safeHrHref('//evil.example/hr/employees?tab=commissions')).toBeNull();
    expect(safeHrHref('/hr/../employees')).toBeNull();
    expect(safeHrHref('javascript:alert(1)')).toBeNull();

    const mapped = hrWatchesToTasks([ownerPendingWatch, ownerClawbackWatch, mgrPendingWatch], {
      ownerName: 'Ly',
      title: (id) => id,
      count: (n) => `${n}`,
      due: (d) => d,
      noDue: 'Không hạn',
      sourceType: 'HR',
      openStep: 'Mở Nhân sự',
    });
    expect(mapped.map((t) => ({ id: t.id, owner: t.owner, status: t.status, href: t.href }))).toEqual([
      {
        id: 'hr-watch:commission-pending-approval',
        owner: 'Ly',
        status: 'needsInput',
        href: '/hr/employees?tab=approvals&section=commissions',
      },
      {
        id: 'hr-watch:commission-clawback-review',
        owner: 'Ly',
        status: 'needsInput',
        href: '/hr/employees?tab=approvals&section=commissions',
      },
      {
        id: 'hr-watch:commission-pending-approval',
        owner: 'Ly',
        status: 'needsInput',
        href: '/hr/my?tab=commissions',
      },
    ]);

    // Interactive VyWorkspacePage 1-click rail navigation for owner watches + L1 dept manager watch
    state.hrActionFeed = { items: [ownerPendingWatch, ownerClawbackWatch] };
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <VyWorkspacePage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    for (let i = 0; i < 30; i += 1) {
      if (container.querySelectorAll('[data-testid="vy-rail-hr-watch"]').length === 2) break;
      await act(async () => {
        await Promise.resolve();
      });
    }

    const watchButtons = container.querySelectorAll('[data-testid="vy-rail-hr-watch"]');
    expect(watchButtons).toHaveLength(2);

    await act(async () => {
      watchButtons[0]!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      watchButtons[1]!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(state.navigated).toEqual([
      { href: '/hoa-mai/hr/employees?tab=approvals&section=commissions' },
      { href: '/hoa-mai/hr/employees?tab=approvals&section=commissions' },
    ]);

    // L1 manager watch navigates to /hoa-mai/hr/my?tab=commissions
    await domHarness.teardownScopedDom();
    state.qc.clear();
    state.navigated = [];
    state.hrActionFeed = { items: [mgrPendingWatch] };

    const bodyMgr = domHarness.installScopedDom();
    const containerMgr = new FakeDomNode(1, 'div');
    bodyMgr.appendChild(containerMgr);
    const rootMgr = createRoot(containerMgr as unknown as Element);
    domHarness.setMountedRoot(rootMgr);

    await act(async () => {
      rootMgr.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <VyWorkspacePage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    for (let i = 0; i < 30; i += 1) {
      if (containerMgr.querySelectorAll('[data-testid="vy-rail-hr-watch"]').length === 1) break;
      await act(async () => {
        await Promise.resolve();
      });
    }
    const mgrWatchBtn = containerMgr.querySelectorAll('[data-testid="vy-rail-hr-watch"]');
    expect(mgrWatchBtn).toHaveLength(1);
    await act(async () => {
      mgrWatchBtn[0]!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(state.navigated).toEqual([{ href: '/hoa-mai/hr/my?tab=commissions' }]);

    // Feed 403 fails closed even when Vy is enabled -> 0 commission watch buttons
    await domHarness.teardownScopedDom();
    state.qc.clear();
    state.navigated = [];
    state.canUseVy = true;
    state.hrActionFeed = null;

    const bodyFeed403 = domHarness.installScopedDom();
    const containerFeed403 = new FakeDomNode(1, 'div');
    bodyFeed403.appendChild(containerFeed403);
    const rootFeed403 = createRoot(containerFeed403 as unknown as Element);
    domHarness.setMountedRoot(rootFeed403);

    await act(async () => {
      rootFeed403.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <VyWorkspacePage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    for (let i = 0; i < 30; i += 1) {
      const feedState = state.qc.getQueryState(['hr', 'today', 'actionFeed', { windowDays: 30 }]);
      if (
        containerFeed403.querySelector('[data-testid="coworker-chat-status"]') !== null &&
        feedState?.status === 'error'
      ) {
        break;
      }
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(state.qc.getQueryState(['hr', 'today', 'actionFeed', { windowDays: 30 }])?.status).toBe('error');
    expect(containerFeed403.querySelectorAll('[data-testid="vy-rail-hr-watch"]')).toHaveLength(0);

    // AI/Vy disabled (canUseVy = false) still renders deterministic HR commission watches and routes on click
    await domHarness.teardownScopedDom();
    state.qc.clear();
    state.navigated = [];
    state.canUseVy = false;
    state.hrActionFeed = { items: [ownerPendingWatch] };

    const bodyVyOff = domHarness.installScopedDom();
    const containerVyOff = new FakeDomNode(1, 'div');
    bodyVyOff.appendChild(containerVyOff);
    const rootVyOff = createRoot(containerVyOff as unknown as Element);
    domHarness.setMountedRoot(rootVyOff);

    await act(async () => {
      rootVyOff.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <VyWorkspacePage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    for (let i = 0; i < 30; i += 1) {
      if (containerVyOff.querySelectorAll('[data-testid="vy-rail-hr-watch"]').length === 1) break;
      await act(async () => {
        await Promise.resolve();
      });
    }
    const vyOffBtns = containerVyOff.querySelectorAll('[data-testid="vy-rail-hr-watch"]');
    expect(vyOffBtns).toHaveLength(1);
    await act(async () => {
      vyOffBtns[0]!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(state.navigated).toEqual([{ href: '/hoa-mai/hr/employees?tab=approvals&section=commissions' }]);
  });

  it('enforces strict vi/en i18n parity, placeholder parity, Vietnamese diacritics, and zero em/en dashes', () => {
    const groups: ReadonlyArray<{ name: string; viObj: unknown; enObj: unknown }> = [
      { name: 'hrMy.stage39c', viObj: viMessages.hrMy.stage39c, enObj: enMessages.hrMy.stage39c },
      {
        name: 'hrEmployees.stage39cCommissions',
        viObj: viMessages.hrEmployees.stage39cCommissions,
        enObj: enMessages.hrEmployees.stage39cCommissions,
      },
      {
        name: 'hrEmployees.actionFeed.stage39c',
        viObj: {
          items: {
            'commission-pending-approval':
              viMessages.hrEmployees.actionFeed.items['commission-pending-approval'],
            'commission-clawback-review':
              viMessages.hrEmployees.actionFeed.items['commission-clawback-review'],
          },
          brief: {
            commissionPendingApproval:
              viMessages.hrEmployees.actionFeed.brief.commissionPendingApproval,
            commissionClawbackReview:
              viMessages.hrEmployees.actionFeed.brief.commissionClawbackReview,
          },
        },
        enObj: {
          items: {
            'commission-pending-approval':
              enMessages.hrEmployees.actionFeed.items['commission-pending-approval'],
            'commission-clawback-review':
              enMessages.hrEmployees.actionFeed.items['commission-clawback-review'],
          },
          brief: {
            commissionPendingApproval:
              enMessages.hrEmployees.actionFeed.brief.commissionPendingApproval,
            commissionClawbackReview:
              enMessages.hrEmployees.actionFeed.brief.commissionClawbackReview,
          },
        },
      },
    ];

    let totalViStrings = 0;
    let viStringsWithDiacritics = 0;

    for (const g of groups) {
      const viMap = collectLeafStrings(g.viObj);
      const enMap = collectLeafStrings(g.enObj);
      expect([...viMap.keys()].sort(), `${g.name} key parity`).toEqual([...enMap.keys()].sort());
      expect(viMap.size, `${g.name} non-empty group`).toBeGreaterThan(0);

      for (const [key, viVal] of viMap.entries()) {
        const enVal = enMap.get(key)!;
        totalViStrings += 1;
        if (VI_DIACRITIC_RE.test(viVal)) {
          viStringsWithDiacritics += 1;
        }
        expect(viVal.trim().length, `${g.name}.${key} vi non-empty`).toBeGreaterThan(0);
        expect(enVal.trim().length, `${g.name}.${key} en non-empty`).toBeGreaterThan(0);
        expect(extractPlaceholders(viVal), `${g.name}.${key} placeholder parity`).toEqual(
          extractPlaceholders(enVal),
        );
        expect(viVal, `${g.name}.${key} vi no em/en dash`).not.toMatch(/[\u2014\u2013]/);
        expect(enVal, `${g.name}.${key} en no em/en dash`).not.toMatch(/[\u2014\u2013]/);
        expect(viVal, `${g.name}.${key} vi full diacritics`).not.toMatch(ASCII_STRIPPED_VI_RE);
        expect(viVal, `${g.name}.${key} vi no hardcoded coworker`).not.toMatch(/\b(Ly|Vy)\b/);
        expect(enVal, `${g.name}.${key} en no hardcoded coworker`).not.toMatch(/\b(Ly|Vy)\b/);
        expect(viVal, `${g.name}.${key} vi #1210`).not.toMatch(
          /Hỏi Ly|Ask Ly|Hỏi \{finance\}|trợ lý|chatbot/i,
        );
        expect(enVal, `${g.name}.${key} en #1210`).not.toMatch(
          /Hỏi Ly|Ask Ly|Ask \{finance\}|assistant|chatbot/i,
        );
      }
    }

    expect(viStringsWithDiacritics / totalViStrings).toBeGreaterThanOrEqual(0.95);
  });
});
