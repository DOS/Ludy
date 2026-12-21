// SPDX-License-Identifier: AGPL-3.0-only
// Stage 39B Slice 5 (S39B-5, #10654): Web cross-channel verification suite covering:
//   - Zero-setup single-location branch hiding (workLocations.length === 0)
//   - Branch-manager UI salary isolation (0 salary/payroll/policy RPCs, branch_self hard-deny,
//     cap escalation, fail-closed on 403)
//   - Single-shot settlement mutual exclusion (payroll vs Finance voucher, disabled after settle,
//     locked-month guard, error code classification)
//   - AI-off parity (manual form, deterministic OCR fallback + receipt memory wipe, deterministic
//     Ly checks llmCost: 0 & deterministic brief tainted: true / humanApprovalRequired: true)
//   - Strict Vy-only #1210 compliance (zero "Hoi Ly" / "Ask Ly" buttons or coworker chat drawers)
//   - Interactive VyTasksRail watch routing (staff-expense-pending, petty-cash-cap-warning) &
//     viewer fail-closed
//   - Strict vi/en i18n key + placeholder parity, full Vietnamese diacritics, zero em/en dashes
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HR_STAFF_EXPENSE_CATEGORY_VALUES,
  type HrActionFeedItem,
  type HrSelfStaffExpenseListResult,
  type HrStaffExpenseBriefResult,
  type HrStaffExpenseListResult,
  type HrStaffExpenseOcrAutofillResult,
  type HrStaffExpensePolicyListResult,
  type HrStaffExpensePolicyView,
  type HrStaffExpenseView,
  type HrWorkLocationView,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const LE_ID = '00000000-0000-7000-8000-000000039b01';
const EMP_ID = '00000000-0000-7000-8000-000000039b02';
const BRANCH_Q1_ID = '00000000-0000-7000-8000-000000039b11';
const BRANCH_Q7_ID = '00000000-0000-7000-8000-000000039b12';
const PROPOSAL_ID = '00000000-0000-7000-8000-000000039b99';
const SHA_A = 'a'.repeat(64);

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  modules: ['kernel', 'finance', 'hr'] as string[],
  search: {} as Record<string, unknown>,
  desktop: true,
  canUseVy: true,
  navigated: [] as Array<{ to?: string; href?: string; params?: Record<string, string>; search?: unknown }>,
  queriedKeys: [] as string[],
  hrActionFeed: { items: [] as HrActionFeedItem[] } as { items: HrActionFeedItem[] } | null,
  staffExpenseListResponse: null as HrStaffExpenseListResult | Error | null,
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
                    legalEntityId: LE_ID,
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
                if (key === 'hr.staffExpense.list') {
                  if (state.staffExpenseListResponse instanceof Error) {
                    return Promise.reject(state.staffExpenseListResponse);
                  }
                  if (state.staffExpenseListResponse) {
                    return Promise.resolve(state.staffExpenseListResponse);
                  }
                  return Promise.reject(
                    Object.assign(new Error('Forbidden'), {
                      status: 403,
                      data: { code: 'HR_STAFF_EXPENSE_BRANCH_FORBIDDEN' },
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
        self: {
          staffExpense: {
            ocrAutofill: vi.fn(),
            checkDuplicate: vi.fn(),
            submit: vi.fn(),
            updateDraft: vi.fn(),
            submitDraft: vi.fn(),
            cancel: vi.fn(),
          },
        },
        staffExpense: {
          approve: vi.fn(),
          reject: vi.fn(),
          settlePayroll: vi.fn(),
          settleVoucher: vi.fn(),
          brief: vi.fn(),
          exportXlsx: vi.fn(),
          policy: {
            upsert: vi.fn(),
            archive: vi.fn(),
          },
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
const { HrSelfStaffExpensesCard } = await import('../src/components/hr-self-staff-expenses-card.tsx');
const {
  HrStaffExpensesQueue,
  extractStaffExpenseErrorCode,
  staffExpenseErrorKey,
} = await import('../src/components/hr-staff-expenses-queue.tsx');
const { readsStaffExpensesSection, resolveEmployeesTabParam } = await import('../src/routes/hr-employees.tsx');
const { resolveHrMyTabParam } = await import('../src/routes/hr-my.tsx');
const { hrWatchHref, hrWatchStatus, hrWatchesToTasks, safeHrHref } = await import('../src/lib/vy-hr-watches.ts');
const { VyWorkspacePage } = await import('../src/routes/vy-workspace.tsx');

const APP_ROOT = join(import.meta.dirname, '..');

const STAGE_39B_WEB_FILES = [
  'src/components/hr-self-staff-expenses-card.tsx',
  'src/components/hr-staff-expenses-queue.tsx',
  'src/components/hr-stage6b-cards.tsx',
  'src/components/hr-action-feed-panel.tsx',
  'src/lib/vy-hr-watches.ts',
  'src/routes/hr-employees.tsx',
  'src/routes/hr-my.tsx',
] as const;

const VI_DIACRITIC_RE = /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;
const ASCII_STRIPPED_VI_RE =
  /\b(khoan chi|chi phi|quy lat vat|hoan ung|quyet toan|chi nhanh|hoa don|bien lai|nhan vien|quan ly|duyet chi|phieu chi)\b/i;

function stripJsComments(source: string): string {
  return source.replace(
    /("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    (_match, stringLiteral: string | undefined) => stringLiteral ?? '',
  );
}

function collectLeafStrings(obj: unknown, prefix = '', out = new Map<string, string>()): Map<string, string> {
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
  return [...new Set([...text.matchAll(/\{([a-zA-Z0-9_]+)(?:,[^}]+)?\}/g)].map((m) => m[1]!))].sort();
}

function renderHtml(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={state.qc}>
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>,
  );
}

function makeClaim(over: Partial<HrStaffExpenseView> & { id: string }): HrStaffExpenseView {
  return {
    legalEntityId: LE_ID,
    employeeId: EMP_ID,
    employeeName: 'Trần Minh Khôi',
    departmentId: null,
    departmentName: null,
    workLocationId: null,
    workLocationName: null,
    category: 'transport_grab',
    expenseOn: '2026-12-10',
    amount: '250000',
    vendorName: 'Grab Vietnam',
    invoiceNumber: 'GRAB-39B-01',
    hasVatInvoice: false,
    description: 'Di chuyển gặp khách hàng quận 1',
    receipt: {
      filename: 'grab-39b.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 4096,
      sha256: SHA_A,
    },
    ocrSuggested: false,
    status: 'submitted',
    settlementMode: null,
    settlementMonth: null,
    payrollRunId: null,
    financeProposalId: null,
    settledAt: null,
    reviewedBy: null,
    reviewedAt: null,
    decisionNote: null,
    createdAt: '2026-12-10T09:00:00.000Z',
    updatedAt: '2026-12-10T09:00:00.000Z',
    canEditDraft: false,
    canSubmitDraft: false,
    canCancel: true,
    canApprove: true,
    canReject: true,
    exceedsBranchCap: false,
    branchCapVnd: '2000000',
    missingVatInvoiceWarning: false,
    duplicateWarning: false,
    duplicateMatchCount: 0,
    duplicateReasons: [],
    ...over,
  };
}

function makePolicy(over: Partial<HrStaffExpensePolicyView> = {}): HrStaffExpensePolicyView {
  return {
    id: null,
    legalEntityId: LE_ID,
    workLocationId: null,
    workLocationName: null,
    category: 'branch_petty_cash',
    monthlySoftCapVnd: '3000000',
    branchManagerMaxApproveVnd: '2000000',
    vatInvoiceThresholdVnd: '200000',
    requireReceipt: false,
    active: true,
    isDefault: false,
    createdAt: null,
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...over,
  };
}

function makeBranch(id: string, name: string, code: string): HrWorkLocationView {
  return {
    id,
    legalEntityId: LE_ID,
    code,
    name,
    address: '123 Nguyễn Huệ, Q1',
    managerUserId: null,
    managerName: null,
    archivedAt: null,
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
  };
}

describe('HR Stage 39B S39B-5 Web cross-channel verification (#10654)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.qc.clear();
    state.modules = ['kernel', 'finance', 'hr'];
    state.search = {};
    state.desktop = true;
    state.canUseVy = true;
    state.navigated = [];
    state.queriedKeys = [];
    state.hrActionFeed = { items: [] };
    state.staffExpenseListResponse = null;
    state.tasksList = [];
    setActiveLocale('vi');
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('enforces zero-setup single-location branch hiding (workLocations.length === 0) on both self and admin surfaces', () => {
    const selfSingle: HrSelfStaffExpenseListResult = {
      employeeId: EMP_ID,
      employeeName: 'Trần Minh Khôi',
      homeLocationId: null,
      workLocations: [],
      policies: [makePolicy()],
      items: [makeClaim({ id: '00000000-0000-7000-8000-000000039b21', status: 'submitted' })],
      totals: { draftTotal: '0', submittedTotal: '250000', approvedTotal: '0', rejectedTotal: '0' },
    };
    const selfMulti: HrSelfStaffExpenseListResult = {
      ...selfSingle,
      homeLocationId: BRANCH_Q1_ID,
      workLocations: [
        { id: BRANCH_Q1_ID, code: 'CN-Q1', name: 'Chi nhánh Quận 1' },
        { id: BRANCH_Q7_ID, code: 'CN-Q7', name: 'Chi nhánh Quận 7' },
      ],
    };

    for (const locale of ['vi', 'en'] as const) {
      const singleHtml = renderHtml(<HrSelfStaffExpensesCard dataOverride={selfSingle} />, locale);
      expect(singleHtml).toContain('hr-self-staff-expenses-card');
      expect(singleHtml).not.toContain('hr-self-staff-expense-branch-field');
      expect(singleHtml).not.toContain('hr-self-staff-expense-branch"');
      for (const cat of HR_STAFF_EXPENSE_CATEGORY_VALUES) {
        expect(singleHtml).toContain(cat);
      }

      const multiHtml = renderHtml(<HrSelfStaffExpensesCard dataOverride={selfMulti} />, locale);
      expect(multiHtml).toContain('hr-self-staff-expense-branch-field');
      expect(multiHtml).toContain('Chi nhánh Quận 1');
    }

    const orgList: HrStaffExpenseListResult = {
      scope: 'org',
      managedLocationIds: [],
      canManagePolicies: true,
      items: [makeClaim({ id: '00000000-0000-7000-8000-000000039b22', status: 'submitted' })],
      totals: { draftTotal: '0', submittedTotal: '250000', approvedTotal: '0', rejectedTotal: '0' },
    };
    const policies: HrStaffExpensePolicyListResult = {
      legalEntityId: LE_ID,
      usingDefaults: true,
      items: [makePolicy()],
    };

    const singleAdminHtml = renderHtml(
      <HrStaffExpensesQueue
        legalEntityId={LE_ID}
        orgSlug="hoa-mai"
        initialPolicyDrawerOpen={true}
        listOverride={orgList}
        policiesOverride={policies}
        workLocationsOverride={[]}
      />,
      'vi',
    );
    expect(singleAdminHtml).not.toContain('hr-staff-expense-branch-filter-wrap');
    expect(singleAdminHtml).not.toContain('hr-staff-expense-policy-branch-wrap');

    const multiAdminHtml = renderHtml(
      <HrStaffExpensesQueue
        legalEntityId={LE_ID}
        orgSlug="hoa-mai"
        initialPolicyDrawerOpen={true}
        listOverride={orgList}
        policiesOverride={policies}
        workLocationsOverride={[
          makeBranch(BRANCH_Q1_ID, 'Chi nhánh Quận 1', 'CN-Q1'),
          makeBranch(BRANCH_Q7_ID, 'Chi nhánh Quận 7', 'CN-Q7'),
        ]}
      />,
      'vi',
    );
    expect(multiAdminHtml).toContain('hr-staff-expense-branch-filter-wrap');
    expect(multiAdminHtml).toContain('hr-staff-expense-policy-branch-wrap');
  });

  it('enforces branch-manager UI salary isolation, zero payroll/policy RPCs, cap escalation, and 403 fail-closed', async () => {
    const underCap = makeClaim({
      id: '00000000-0000-7000-8000-000000039b31',
      workLocationId: BRANCH_Q1_ID,
      workLocationName: 'Chi nhánh Quận 1',
      amount: '850000',
      status: 'submitted',
      canApprove: true,
      canReject: true,
      exceedsBranchCap: false,
    });
    const overCap = makeClaim({
      id: '00000000-0000-7000-8000-000000039b32',
      workLocationId: BRANCH_Q1_ID,
      workLocationName: 'Chi nhánh Quận 1',
      amount: '3500000',
      status: 'submitted',
      canApprove: false,
      canReject: true,
      exceedsBranchCap: true,
      branchCapVnd: '2000000',
    });
    const branchList: HrStaffExpenseListResult = {
      scope: 'branch',
      managedLocationIds: [BRANCH_Q1_ID],
      canManagePolicies: false,
      items: [underCap, overCap],
      totals: { draftTotal: '0', submittedTotal: '4350000', approvedTotal: '0', rejectedTotal: '0' },
    };

    for (const locale of ['vi', 'en'] as const) {
      const html = renderHtml(<HrStaffExpensesQueue mode="branch_self" listOverride={branchList} />, locale);
      expect(html).toContain('hr-branch-staff-expenses-queue');
      expect(html).toContain('hr-staff-expense-approve');
      expect(html).toContain('hr-staff-expense-escalation-notice');
      expect(html).not.toContain('hr-staff-expense-policy-toggle');
      expect(html).not.toContain('hr-staff-expense-policy-drawer');
      expect(html).not.toContain('hr-staff-expense-export-xlsx');
      expect(html).not.toContain('hr-staff-expense-settlement-controls');
      expect(html).not.toContain('hr-staff-expense-settle-payroll');
      expect(html).not.toContain('hr-staff-expense-settle-voucher');
    }

    // Even if server payload claims org scope inside branch_self, branch_self hard-denies owner controls
    const forgedOrgScope: HrStaffExpenseListResult = {
      ...branchList,
      scope: 'org',
      canManagePolicies: true,
    };
    const safeHtml = renderHtml(<HrStaffExpensesQueue mode="branch_self" listOverride={forgedOrgScope} />, 'vi');
    expect(safeHtml).not.toContain('hr-staff-expense-policy-toggle');
    expect(safeHtml).not.toContain('hr-staff-expense-export-xlsx');
    expect(safeHtml).not.toContain('hr-staff-expense-settlement-controls');

    // Interactive DOM mount in branch_self mode: verifies ZERO payroll/policy/workLocation RPCs and 403 fail-closed
    state.staffExpenseListResponse = branchList;
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <HrStaffExpensesQueue mode="branch_self" />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    for (let i = 0; i < 20; i += 1) {
      if (container.querySelector('#hr-branch-staff-expenses-queue') !== null) break;
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(container.querySelector('#hr-branch-staff-expenses-queue')).not.toBeNull();
    expect(state.queriedKeys).not.toContain('hr.payroll.runs.list');
    expect(state.queriedKeys).not.toContain('hr.staffExpense.policy.list');
    expect(state.queriedKeys).not.toContain('hr.workLocations.list');

    // Non-branch-manager member receiving 403 fails closed with empty render
    await domHarness.teardownScopedDom();
    state.qc.clear();
    state.queriedKeys = [];
    state.staffExpenseListResponse = Object.assign(new Error('Forbidden'), {
      status: 403,
      data: { code: 'HR_STAFF_EXPENSE_BRANCH_FORBIDDEN' },
    });

    const body403 = domHarness.installScopedDom();
    const container403 = new FakeDomNode(1, 'div');
    body403.appendChild(container403);
    const root403 = createRoot(container403 as unknown as Element);
    domHarness.setMountedRoot(root403);

    await act(async () => {
      root403.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <HrStaffExpensesQueue mode="branch_self" />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    const findStaffExpenseListError = () =>
      state.qc
        .getQueryCache()
        .findAll({ queryKey: ['hr', 'staffExpense', 'list'] })
        .some((q) => q.state.status === 'error');
    for (let i = 0; i < 30; i += 1) {
      if (findStaffExpenseListError()) break;
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(findStaffExpenseListError()).toBe(true);
    expect(container403.querySelector('#hr-branch-staff-expenses-queue')).toBeNull();
    expect(container403.querySelector('[data-testid="hr-staff-expense-queue-error"]')).toBeNull();
    expect(state.queriedKeys).not.toContain('hr.payroll.runs.list');
  });

  it('enforces single-shot settlement mutual exclusion, locked-month guard, and known error mappings', () => {
    const unsettled = makeClaim({
      id: '00000000-0000-7000-8000-000000039b41',
      status: 'approved',
      expenseOn: '2026-12-12',
      canApprove: false,
      canReject: false,
    });
    const settledPayroll = makeClaim({
      id: '00000000-0000-7000-8000-000000039b42',
      status: 'approved',
      settlementMode: 'payroll_reimbursement',
      settlementMonth: '2026-11',
      settledAt: '2026-12-12T10:00:00.000Z',
      canApprove: false,
      canReject: false,
    });
    const settledVoucher = makeClaim({
      id: '00000000-0000-7000-8000-000000039b43',
      status: 'approved',
      settlementMode: 'finance_voucher',
      financeProposalId: PROPOSAL_ID,
      settledAt: '2026-12-12T11:00:00.000Z',
      canApprove: false,
      canReject: false,
    });

    const list: HrStaffExpenseListResult = {
      scope: 'org',
      managedLocationIds: [],
      canManagePolicies: true,
      items: [unsettled, settledPayroll, settledVoucher],
      totals: { draftTotal: '0', submittedTotal: '0', approvedTotal: '750000', rejectedTotal: '0' },
    };

    const html = renderHtml(
      <HrStaffExpensesQueue
        legalEntityId={LE_ID}
        orgSlug="hoa-mai"
        listOverride={list}
        policiesOverride={{ legalEntityId: LE_ID, usingDefaults: false, items: [makePolicy()] }}
        workLocationsOverride={[]}
        lockedRunMonthsOverride={new Set([`${LE_ID}:2026-12`])}
      />,
      'vi',
    );

    // Unsettled claim shows settlement controls + locked-month warning for 2026-12
    expect(html).toContain('hr-staff-expense-settlement-controls');
    expect(html).toContain('hr-staff-expense-month-locked');
    // Settled claims show locked summary + Finance inbox proposal link and keep both buttons disabled
    expect(html).toContain('hr-staff-expense-settled-summary');
    expect(html).toContain(`href="/hoa-mai/inbox/${PROPOSAL_ID}"`);

    // Settled-only list must render zero active (non-disabled) settle buttons
    const settledOnlyHtml = renderHtml(
      <HrStaffExpensesQueue
        legalEntityId={LE_ID}
        orgSlug="hoa-mai"
        listOverride={{ ...list, items: [settledPayroll, settledVoucher] }}
        policiesOverride={{ legalEntityId: LE_ID, usingDefaults: false, items: [makePolicy()] }}
        workLocationsOverride={[]}
      />,
      'vi',
    );
    const settleBtnTags =
      settledOnlyHtml.match(/<button[^>]*data-testid="hr-staff-expense-settle-(?:payroll|voucher)"[^>]*>/g) ?? [];
    expect(settleBtnTags.length).toBeGreaterThanOrEqual(4);
    for (const tag of settleBtnTags) {
      expect(tag, `settled button must be disabled: ${tag}`).toMatch(/\bdisabled(?:="")?\b/);
    }

    // Known error code classification
    expect(extractStaffExpenseErrorCode({ data: { code: 'HR_STAFF_EXPENSE_ALREADY_SETTLED' } })).toBe(
      'HR_STAFF_EXPENSE_ALREADY_SETTLED',
    );
    expect(staffExpenseErrorKey('HR_STAFF_EXPENSE_ALREADY_SETTLED')).toBe('alreadySettled');
    expect(staffExpenseErrorKey('HR_STAFF_EXPENSE_FINANCE_UNAVAILABLE')).toBe('financeUnavailable');
    expect(staffExpenseErrorKey('HR_STAFF_EXPENSE_PAYROLL_NOT_SYNCED')).toBe('payrollNotSynced');
    expect(staffExpenseErrorKey('HR_STAFF_EXPENSE_EXCEEDS_BRANCH_CAP')).toBe('exceedsBranchCap');
    expect(staffExpenseErrorKey('HR_STAFF_EXPENSE_BRANCH_FORBIDDEN')).toBe('branchForbidden');
    expect(staffExpenseErrorKey('HR_STAFF_EXPENSE_RECEIPT_REQUIRED')).toBe('receiptRequired');
  });

  it('enforces AI-off parity, receipt memory wipe, and strict Vy-only #1210 compliance across Stage 39B Web surfaces', () => {
    const aiOffOcr: HrStaffExpenseOcrAutofillResult = {
      available: true,
      reason: 'ok',
      receiptMeta: {
        filename: 'grab-off.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 2048,
        sha256: SHA_A,
      },
      draft: {
        format: 'pdf',
        category: 'transport_grab',
        vendorName: 'Grab Vietnam',
        invoiceNumber: 'GRAB-OFF-01',
        expenseOn: '2026-12-10',
        amount: '250000',
        description: 'Cuốc xe gặp khách hàng',
        textDetected: true,
        extractedChars: 120,
        detectedFieldCount: 4,
        ai: { ok: false, reason: 'off' },
        tainted: true,
        draftKind: 'proposal',
        autoSaved: false,
        autonomousDecision: 'none',
      },
      persistedRawImage: false,
      tainted: true,
      autoSaved: false,
    };

    const selfData: HrSelfStaffExpenseListResult = {
      employeeId: EMP_ID,
      employeeName: 'Trần Minh Khôi',
      homeLocationId: null,
      workLocations: [],
      policies: [makePolicy()],
      items: [],
      totals: { draftTotal: '0', submittedTotal: '0', approvedTotal: '0', rejectedTotal: '0' },
    };
    const selfHtmlVi = renderHtml(<HrSelfStaffExpensesCard dataOverride={selfData} initialOcrResult={aiOffOcr} />, 'vi');
    expect(selfHtmlVi).toContain('hr-staff-receipt-tainted-badge');
    expect(selfHtmlVi).toContain('hr-staff-receipt-ocr-status');
    expect(selfHtmlVi).toContain(viMessages.hrMy.stage39b.ocrDeterministicHelp);

    const deterministicBrief: HrStaffExpenseBriefResult = {
      legalEntityId: LE_ID,
      month: '2026-12',
      scope: 'org',
      summary: 'Tổng hợp xác định 2 khoản chi trong tháng 2026-12.',
      highlights: ['E1 tại B1 có cảnh báo trùng chứng từ.'],
      checks: [
        {
          code: 'duplicate_receipt',
          severity: 'warn',
          count: 1,
          llmCost: 0,
          summaryVi: '1 khoản nghi trùng biên lai.',
          summaryEn: '1 possible duplicate receipt.',
        },
        {
          code: 'monthly_soft_cap_alert',
          severity: 'warn',
          count: 1,
          llmCost: 0,
          summaryVi: '1 nhóm chi vượt hạn mức tháng.',
          summaryEn: '1 category exceeded monthly soft cap.',
        },
        {
          code: 'missing_vat_invoice',
          severity: 'warn',
          count: 1,
          llmCost: 0,
          summaryVi: '1 khoản thiếu hóa đơn GTGT.',
          summaryEn: '1 claim missing VAT invoice.',
        },
      ],
      nextActions: ['Kiểm tra biên lai gốc trước khi duyệt.'],
      tainted: true,
      humanApprovalRequired: true,
      ai: { ok: false, reason: 'off' },
    };

    const queueHtmlVi = renderHtml(
      <HrStaffExpensesQueue
        legalEntityId={LE_ID}
        orgSlug="hoa-mai"
        listOverride={{
          scope: 'org',
          managedLocationIds: [],
          canManagePolicies: true,
          items: [
            makeClaim({
              id: '00000000-0000-7000-8000-000000039b51',
              duplicateWarning: true,
              duplicateMatchCount: 1,
              duplicateReasons: ['receipt_sha256'],
              missingVatInvoiceWarning: true,
            }),
          ],
          totals: { draftTotal: '0', submittedTotal: '250000', approvedTotal: '0', rejectedTotal: '0' },
        }}
        policiesOverride={{ legalEntityId: LE_ID, usingDefaults: false, items: [makePolicy()] }}
        workLocationsOverride={[]}
        briefOverride={deterministicBrief}
      />,
      'vi',
    );
    expect(queueHtmlVi).toContain('hr-staff-expense-deterministic-strip');
    expect(queueHtmlVi).toContain('hr-staff-expense-ly-tainted-badge');
    expect(queueHtmlVi).toContain('hr-staff-expense-ly-mode-badge');
    expect(queueHtmlVi).toContain(viMessages.hrEmployees.stage39bExpenses.lyBriefModeDeterministic);
    expect(queueHtmlVi).toContain('hr-staff-expense-check-duplicate_receipt');
    expect(queueHtmlVi).toContain('hr-staff-expense-check-monthly_soft_cap_alert');
    expect(queueHtmlVi).toContain('hr-staff-expense-check-missing_vat_invoice');

    // Strict Vy-only #1210 check on rendered HTML (VI & EN) and source files
    for (const rendered of [selfHtmlVi, queueHtmlVi]) {
      expect(rendered).not.toMatch(/Hỏi Ly|Ask Ly|trợ lý Ly|assistant Ly|chatbot/i);
      expect(rendered).not.toMatch(/coworker-chat-drawer|ly-chat-drawer|chat-switcher/i);
    }

    const selfCardSrc = readFileSync(join(APP_ROOT, 'src/components/hr-self-staff-expenses-card.tsx'), 'utf8');
    expect(selfCardSrc).toContain('bytes.fill(0)');

    for (const rel of STAGE_39B_WEB_FILES) {
      const codeOnly = stripJsComments(readFileSync(join(APP_ROOT, rel), 'utf8'));
      expect(codeOnly, `${rel} must not contain Hoi Ly / Ask Ly / chatbot (#1210)`).not.toMatch(
        /Hỏi Ly|Ask Ly|trợ lý Ly|assistant Ly|coworker-chat-drawer|ly-chat-drawer/i,
      );
      expect(codeOnly, `${rel} must not contain Unicode em/en dashes`).not.toMatch(/[\u2014\u2013]/);
    }
  });

  it('routes staff-expense-pending and petty-cash-cap-warning watches in VyTasksRail with 1-click navigation and viewer fail-closed', async () => {
    const pendingWatch: HrActionFeedItem = {
      id: 'staff-expense-pending',
      category: 'staff_expense_pending',
      bucket: 'attention',
      count: 3,
      dueDate: null,
      daysRemaining: null,
      severity: 'warn',
      href: '/hr/employees',
      tabHint: 'staff_expenses',
    };
    const capWarningWatch: HrActionFeedItem = {
      id: 'petty-cash-cap-warning',
      category: 'petty_cash_cap_warning',
      bucket: 'attention',
      count: 1,
      dueDate: null,
      daysRemaining: null,
      severity: 'critical',
      href: '/hr/employees',
      tabHint: 'staff_expenses',
    };
    const branchPendingWatch: HrActionFeedItem = {
      ...pendingWatch,
      href: '/hr/my',
    };

    expect(hrWatchStatus(pendingWatch)).toBe('needsInput');
    expect(hrWatchStatus(capWarningWatch)).toBe('needsInput');
    expect(hrWatchStatus({ ...capWarningWatch, severity: 'warn' })).toBe('tracking');
    expect(hrWatchHref(pendingWatch)).toBe('/hr/employees?tab=approvals&section=staff_expenses');
    expect(hrWatchHref(capWarningWatch)).toBe('/hr/employees?tab=approvals&section=staff_expenses');
    expect(hrWatchHref(branchPendingWatch)).toBe('/hr/my?tab=staff_expenses');
    expect(resolveEmployeesTabParam('?tab=staff_expenses')).toBe('approvals');
    expect(readsStaffExpensesSection('?tab=approvals&section=staff_expenses')).toBe(true);
    expect(resolveHrMyTabParam('?tab=staff_expenses')).toBe('pay');
    expect(safeHrHref('//evil.example/hr/employees?tab=staff_expenses')).toBeNull();
    expect(safeHrHref('/hr/../employees')).toBeNull();
    expect(safeHrHref('javascript:alert(1)')).toBeNull();

    const mapped = hrWatchesToTasks([pendingWatch, capWarningWatch], {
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
        id: 'hr-watch:staff-expense-pending',
        owner: 'Ly',
        status: 'needsInput',
        href: '/hr/employees?tab=approvals&section=staff_expenses',
      },
      {
        id: 'hr-watch:petty-cash-cap-warning',
        owner: 'Ly',
        status: 'needsInput',
        href: '/hr/employees?tab=approvals&section=staff_expenses',
      },
    ]);

    // Interactive VyWorkspacePage 1-click rail navigation for both Stage 39B watches
    state.hrActionFeed = { items: [pendingWatch, capWarningWatch] };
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
      { href: '/hoa-mai/hr/employees?tab=approvals&section=staff_expenses' },
      { href: '/hoa-mai/hr/employees?tab=approvals&section=staff_expenses' },
    ]);

    // Viewer fails closed on hr.today.actionFeed -> 0 Stage 39B watch buttons
    await domHarness.teardownScopedDom();
    state.qc.clear();
    state.navigated = [];
    state.canUseVy = false;
    state.hrActionFeed = null;

    const bodyViewer = domHarness.installScopedDom();
    const containerViewer = new FakeDomNode(1, 'div');
    bodyViewer.appendChild(containerViewer);
    const rootViewer = createRoot(containerViewer as unknown as Element);
    domHarness.setMountedRoot(rootViewer);

    await act(async () => {
      rootViewer.render(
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
        containerViewer.querySelector('[data-testid="coworker-chat-status"]') !== null &&
        feedState?.status === 'error'
      ) {
        break;
      }
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(state.qc.getQueryState(['hr', 'today', 'actionFeed', { windowDays: 30 }])?.status).toBe('error');
    expect(containerViewer.querySelectorAll('[data-testid="vy-rail-hr-watch"]')).toHaveLength(0);
  });

  it('enforces strict vi/en i18n parity, placeholder parity, Vietnamese diacritics, and zero em/en dashes', () => {
    const groups: ReadonlyArray<{ name: string; viObj: unknown; enObj: unknown }> = [
      { name: 'hrMy.stage39b', viObj: viMessages.hrMy.stage39b, enObj: enMessages.hrMy.stage39b },
      {
        name: 'hrEmployees.stage39bExpenses',
        viObj: viMessages.hrEmployees.stage39bExpenses,
        enObj: enMessages.hrEmployees.stage39bExpenses,
      },
      {
        name: 'hrEmployees.actionFeed.stage39b',
        viObj: {
          items: {
            'staff-expense-pending': viMessages.hrEmployees.actionFeed.items['staff-expense-pending'],
            'petty-cash-cap-warning': viMessages.hrEmployees.actionFeed.items['petty-cash-cap-warning'],
          },
          brief: {
            staffExpensePending: viMessages.hrEmployees.actionFeed.brief.staffExpensePending,
            pettyCashCapWarning: viMessages.hrEmployees.actionFeed.brief.pettyCashCapWarning,
          },
        },
        enObj: {
          items: {
            'staff-expense-pending': enMessages.hrEmployees.actionFeed.items['staff-expense-pending'],
            'petty-cash-cap-warning': enMessages.hrEmployees.actionFeed.items['petty-cash-cap-warning'],
          },
          brief: {
            staffExpensePending: enMessages.hrEmployees.actionFeed.brief.staffExpensePending,
            pettyCashCapWarning: enMessages.hrEmployees.actionFeed.brief.pettyCashCapWarning,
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
        expect(extractPlaceholders(viVal), `${g.name}.${key} placeholder parity`).toEqual(extractPlaceholders(enVal));
        expect(viVal, `${g.name}.${key} vi no em/en dash`).not.toMatch(/[\u2014\u2013]/);
        expect(enVal, `${g.name}.${key} en no em/en dash`).not.toMatch(/[\u2014\u2013]/);
        expect(viVal, `${g.name}.${key} vi full diacritics`).not.toMatch(ASCII_STRIPPED_VI_RE);
        expect(viVal, `${g.name}.${key} vi no Hoi Ly/chatbot (#1210)`).not.toMatch(/Hỏi Ly|Ask Ly|trợ lý Ly|chatbot/i);
        expect(enVal, `${g.name}.${key} en no Ask Ly/chatbot (#1210)`).not.toMatch(/Hỏi Ly|Ask Ly|assistant Ly|chatbot/i);
      }
    }

    expect(viStringsWithDiacritics / totalViStrings).toBeGreaterThanOrEqual(0.95);
  });
});
