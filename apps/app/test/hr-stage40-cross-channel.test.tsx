// SPDX-License-Identifier: AGPL-3.0-only
// Stage 40 S40-5 Wave 2 (#11631, docs/plan/payroll.md section 42):
// Web cross-channel verification suite covering:
//   - global (USD / JPY) vs vn (VND) rendering parity across /hr/payroll, /hr/my, /hr/declarations,
//     /hr/attendance holidays, and Global Deduction Rules drawer
//   - Hidden Vietnam statutory panels on global orgs (VietQR, VN bank export, 13th month, GL reconcile,
//     VN close hub, BHXH/PIT/filing pack) while preserving 100% vn org parity
//   - English payslip PDF & generic CSV bank export triggers (including interactive click & non-admin fail-closed)
//   - Ly 3 deterministic badges (global_missing_payout_details, global_net_variance_outlier,
//     global_vn_statutory_leak_guard) & AI-on/AI-off brief without "Ask Ly" / "Hỏi Ly" buttons (#1210)
//   - Interactive VyWorkspacePage & VyTasksRail watch routing (global-payroll-draft-open,
//     global-payroll-missing-payout-details), cross-org slug reset, viewer 403 fail-closed,
//     AI/Vy-off deterministic rendering, and full vi/en i18n parity with zero em/en dashes
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrActionFeedItem,
  HrGlobalDeductionRuleListResult,
  HrGlobalPayrollBriefResult,
  HrPayslip,
  HrRunSheet,
  HrRunSummary,
  PayrollSettlement,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const LE_ID = '00000000-0000-7000-8000-000000040501';
const RUN_USD = '00000000-0000-7000-8000-000000040511';
const RUN_JPY = '00000000-0000-7000-8000-000000040512';
const RUN_VN = '00000000-0000-7000-8000-000000040513';
const LINE_USD = '00000000-0000-7000-8000-000000040521';
const LINE_JPY = '00000000-0000-7000-8000-000000040522';
const LINE_VN = '00000000-0000-7000-8000-000000040523';
const EMP_1 = '00000000-0000-7000-8000-000000040531';
const RULE_1 = '00000000-0000-7000-8000-000000040541';
const PROPOSAL_1 = '00000000-0000-7000-8000-000000040551';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  slug: 'acme-us',
  modules: ['kernel', 'finance', 'hr'] as string[],
  search: {} as Record<string, unknown>,
  desktop: true,
  canUseVy: true,
  navigated: [] as Array<{ to?: string; href?: string; params?: Record<string, string>; search?: unknown }>,
  hrActionFeed: { items: [] as HrActionFeedItem[] } as { items: HrActionFeedItem[] } | null,
  tasksList: [] as Array<{ id: string; title: string; status: string; createdAt?: string }>,
  bankCsvSpy: vi.fn(),
  payslipPdfSpy: vi.fn(),
  selfPayslipPdfSpy: vi.fn(),
  globalBriefSpy: vi.fn(),
  downloadTextSpy: vi.fn(),
  downloadBase64Spy: vi.fn(),
}));

vi.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? createElement('div', { 'data-slot': 'sheet' }, children) : null,
  SheetContent: ({
    closeLabel,
    children,
    ...rest
  }: {
    closeLabel?: string;
    children?: ReactNode;
    [k: string]: unknown;
  }) =>
    createElement(
      'section',
      { 'data-slot': 'sheet-content', 'aria-label': closeLabel, ...rest },
      children,
    ),
  SheetHeader: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
    createElement('header', { 'data-slot': 'sheet-header', ...rest }, children),
  SheetTitle: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
    createElement('h2', { 'data-slot': 'sheet-title', ...rest }, children),
  SheetDescription: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
    createElement('p', { 'data-slot': 'sheet-description', ...rest }, children),
  SheetBody: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
    createElement('div', { 'data-slot': 'sheet-body', ...rest }, children),
  SheetFooter: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
    createElement('footer', { 'data-slot': 'sheet-footer', ...rest }, children),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement: h } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: state.slug }),
    useSearch: () => state.search,
    useRouter: () => ({ navigate: vi.fn() }),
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
      return h('a', { href: `${base}${query}${hash ? `#${hash}` : ''}`, className, ...rest }, children);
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
    getCurrentOrg: () => state.slug,
  };
});

vi.mock('../src/lib/hr-currency.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/hr-currency.ts')>();
  return {
    ...actual,
    downloadTextFile: state.downloadTextSpy,
    downloadBase64File: state.downloadBase64Spy,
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
            const queryKey = options?.input === undefined ? [...path, {}] : [...path, options.input];
            return {
              queryKey,
              queryFn: () => {
                const key = path.join('.');
                if (key === 'me.get') {
                  return Promise.resolve({
                    orgs: [
                      { slug: 'acme-us', orgId: 'org-acme-us', role: 'owner' },
                      { slug: 'tokyo-craft', orgId: 'org-tokyo-craft', role: 'owner' },
                    ],
                  });
                }
                if (key === 'ai.meter') {
                  return Promise.resolve({
                    aiOn: true,
                    percent: 12,
                    state: 'ok',
                    scope: 'org',
                    resetAt: '2026-12-31T00:00:00Z',
                    used: 12,
                    limit: 100,
                    remaining: 88,
                  });
                }
                if (key === 'hr.today.actionFeed') {
                  if (state.hrActionFeed === null) {
                    return Promise.reject(Object.assign(new Error('Forbidden'), { status: 403 }));
                  }
                  return Promise.resolve({
                    asOfDate: '2026-12-22',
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
                if (key === 'tasks.list') return Promise.resolve(state.tasksList);
                if (key === 'today.list') return Promise.resolve({ items: [] });
                if (key === 'chart.get') return Promise.resolve({ positions: [] });
                if (key === 'chart.templates') return Promise.resolve({ templates: [] });
                return Promise.reject(new Error(`unmocked query ${key}`));
              },
            };
          };
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: vi.fn() });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      hr: {
        globalDeduction: {
          rule: { list: vi.fn(), upsert: vi.fn(), archive: vi.fn() },
        },
        payroll: {
          bankFileExportCsv: state.bankCsvSpy,
          globalBrief: state.globalBriefSpy,
          lines: { payslipPdf: state.payslipPdfSpy },
        },
        self: {
          payslips: { pdf: state.selfPayslipPdfSpy, explain: vi.fn() },
        },
      },
      inbox: { request: vi.fn() },
    },
    queryClient: state.qc,
    apiFetch: vi.fn(),
    clientForOrg: () => ({}),
    getCurrentOrg: () => state.slug,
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

const { I18nProvider, OrgCurrencyProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { HrGlobalDeductionRulesDrawer } = await import('../src/components/hr-global-deduction-rules-drawer.tsx');
const { HrGlobalPayrollClosePanel } = await import('../src/components/hr-global-payroll-close-panel.tsx');
const { HrHolidayCalendarPanel } = await import('../src/components/hr-stage11a-holiday-ot-panels.tsx');
const { HrPayrollContent, Sheet, Payslip, resolvePayrollTabParam } = await import('../src/routes/hr-payroll.tsx');
const { SelfPayslipDetail } = await import('../src/routes/hr-my.tsx');
const { HrDeclarationsContent } = await import('../src/routes/hr-declarations.tsx');
const { HR_WATCH_ID_PREFIX, hrWatchHref, hrWatchStatus, hrWatchesToTasks, safeHrHref } = await import(
  '../src/lib/vy-hr-watches.ts'
);
const { VyWorkspacePage } = await import('../src/routes/vy-workspace.tsx');

const APP_ROOT = join(import.meta.dirname, '..');

const STAGE_40_HR_WEB_FILES = [
  'src/lib/hr-currency.ts',
  'src/components/hr-global-deduction-rules-drawer.tsx',
  'src/components/hr-global-payroll-close-panel.tsx',
  'src/components/hr-stage11a-holiday-ot-panels.tsx',
  'src/lib/vy-hr-watches.ts',
  'src/routes/hr-payroll.tsx',
  'src/routes/hr-my.tsx',
  'src/routes/hr-declarations.tsx',
] as const;

const VI_DIACRITIC_RE =
  /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;
const ASCII_STRIPPED_VI_RE =
  /\b(bang luong|phieu luong|khau tru|ngan hang|toan cau|ngay le)\b/i;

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

function renderHtml(
  node: ReactNode,
  options: { locale?: 'vi' | 'en'; currency?: string } = {},
): string {
  setActiveLocale(options.locale ?? 'en');
  return renderToStaticMarkup(
    <QueryClientProvider client={state.qc}>
      <I18nProvider>
        <OrgCurrencyProvider currency={options.currency ?? 'USD'}>{node}</OrgCurrencyProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
}

function makePayslip(pack: 'global' | 'vn', currency: 'USD' | 'JPY' | 'VND'): HrPayslip {
  const isGlobal = pack === 'global';
  const isJpy = currency === 'JPY';
  return {
    lineId: currency === 'VND' ? LINE_VN : isJpy ? LINE_JPY : LINE_USD,
    runId: currency === 'VND' ? RUN_VN : isJpy ? RUN_JPY : RUN_USD,
    month: '2026-12',
    status: 'approved',
    currency,
    localizationPack: pack,
    employerName: !isGlobal ? 'Cong ty TNHH Hoa Mai' : isJpy ? 'Tokyo Craft KK' : 'Acme Global Inc.',
    employeeName: !isGlobal ? 'Nguyen Van An' : isJpy ? 'Kenji Sato' : 'Alice Morgan',
    figures: isGlobal
      ? {
          gross: isJpy ? '500000' : '5000.00',
          employeeInsurance: '0',
          taxableIncome: isJpy ? '500000' : '5000.00',
          pit: isJpy ? '50000' : '500.00',
          net: isJpy ? '450000' : '4500.00',
          employerInsurance: '0',
          unionFee: '0',
          employerCost: isJpy ? '500000' : '5000.00',
        }
      : {
          gross: '25000000',
          employeeInsurance: '2625000',
          taxableIncome: '11375000',
          pit: '850000',
          net: '21525000',
          employerInsurance: '5375000',
          unionFee: '500000',
          employerCost: '30875000',
        },
    breakdown: (isGlobal
      ? {
          pay: { baseWage: isJpy ? '500000' : '5000.00', allowances: [], overtime: [], nightWork: null, bonus: '0', unpaidReduction: '0' },
          insurance: { funds: [], suspended: null },
          tax: { mode: 'global_voluntary' },
          deductions: { advance: '0', damage: '0', other: '0' },
        }
      : {
          pay: { baseWage: '25000000', allowances: [], overtime: [], nightWork: null, bonus: '0', unpaidReduction: '0' },
          insurance: {
            funds: [{ fund: 'retirement_death', employee: '2000000', employer: '3500000' }],
            suspended: null,
          },
          tax: { mode: 'progressive' },
          deductions: { advance: '0', damage: '0', other: '0' },
        }) as unknown as HrPayslip['breakdown'],
    inputs: {} as HrPayslip['inputs'],
  };
}

function makeSheet(pack: 'global' | 'vn', currency: 'USD' | 'JPY' | 'VND'): HrRunSheet {
  const slip = makePayslip(pack, currency);
  return {
    run: {
      id: slip.runId,
      legalEntityId: LE_ID,
      month: '2026-12',
      status: 'approved',
      workingDays: '22',
      approvedAt: '2026-12-20T00:00:00Z',
      employerName: slip.employerName,
      currency,
      localizationPack: pack,
    },
    fingerprint: 'fp-cross-1',
    approvable: true,
    obstacles: [],
    blocking: [],
    rules: [],
    totals: slip.figures,
    lines: [
      {
        id: slip.lineId,
        employeeId: EMP_1,
        employeeName: slip.employeeName,
        kind: 'pay',
        status: 'calculated',
        flags: [],
        checks: [],
        refusal: null,
        note: null,
        adjustsMonth: null,
        figures: slip.figures,
        breakdown: slip.breakdown as unknown as HrRunSheet['lines'][number]['breakdown'],
        inputs: {} as HrRunSheet['lines'][number]['inputs'],
      },
    ],
  };
}

function makeBrief(currency: 'USD' | 'JPY', aiOn: boolean): HrGlobalPayrollBriefResult {
  const isJpy = currency === 'JPY';
  return {
    runId: isJpy ? RUN_JPY : RUN_USD,
    month: '2026-12',
    currency,
    localizationPack: 'global',
    checks: [
      {
        code: 'global_missing_payout_details',
        severity: 'warn',
        count: 1,
        llmCost: 0,
        aliases: ['E2'],
        summaryVi: '1 nhân sự thiếu thông tin tài khoản nhận lương (E2).',
        summaryEn: '1 payable employee is missing bank payout details (E2).',
      },
      {
        code: 'global_net_variance_outlier',
        severity: 'warn',
        count: 1,
        llmCost: 0,
        aliases: ['E1'],
        summaryVi: '1 nhân sự biến động thực nhận vượt +/-25% (E1).',
        summaryEn: '1 employee has net pay variance beyond +/-25% (E1).',
      },
      {
        code: 'global_vn_statutory_leak_guard',
        severity: 'info',
        count: 0,
        llmCost: 0,
        aliases: [],
        summaryVi: 'Không phát hiện khoản khấu trừ luật định Việt Nam.',
        summaryEn: 'Zero Vietnam statutory deductions detected on Global run lines.',
      },
    ],
    summary: aiOn
      ? `Global payroll 2026-12 (${currency}) has 1 missing payout detail (E2) and 1 net variance outlier (E1).`
      : `Deterministic summary: 2026-12 ${currency} run has 1 missing payout detail (E2) and 1 variance alert (E1).`,
    highlights: ['E2 requires bank payout details before CSV export.'],
    nextActions: ['Collect payout details for E2 and review E1 variance before approval.'],
    ai: aiOn ? { ok: true, reason: 'ok' } : { ok: false, reason: 'off' },
    tainted: true,
    humanApprovalRequired: true,
  };
}

describe('HR Stage 40 S40-5 Web cross-channel verification (#11631)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.qc.clear();
    state.slug = 'acme-us';
    state.modules = ['kernel', 'finance', 'hr'];
    state.search = {};
    state.desktop = true;
    state.canUseVy = true;
    state.navigated = [];
    state.hrActionFeed = { items: [] };
    state.tasksList = [];
    state.bankCsvSpy.mockReset();
    state.payslipPdfSpy.mockReset();
    state.selfPayslipPdfSpy.mockReset();
    state.globalBriefSpy.mockReset();
    state.downloadTextSpy.mockReset();
    state.downloadBase64Spy.mockReset();
    setActiveLocale('en');
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('verifies global (USD/JPY) vs vn (VND) rendering parity and hides Vietnam statutory panels in Global Mode', () => {
    // 1. Global USD payroll sheet hides VN bank file, VietQR, 13th month, GL reconcile, and has zero VND/₫ leaks.
    state.qc.setQueryData(['hr', 'payroll', 'runs', 'sheet', { runId: RUN_USD }], makeSheet('global', 'USD'));
    const usdSheetHtml = renderHtml(
      <Sheet
        runId={RUN_USD}
        approvedRuns={[]}
        onBack={() => undefined}
        orgSlug="acme-us"
        isOwnerOrAdmin={true}
        isGlobalOrg={true}
        orgCurrency="USD"
        onOpenDeductionRules={() => undefined}
      />,
      { locale: 'en', currency: 'USD' },
    );
    expect(usdSheetHtml).toContain('$5,000.00');
    expect(usdSheetHtml).toContain('$4,500.00');
    expect(usdSheetHtml).toContain('data-testid="hr-global-payroll-close-panel"');
    expect(usdSheetHtml).not.toContain('data-testid="hr-bank-file"');
    expect(usdSheetHtml).not.toContain('data-testid="hr-payroll-vietqr"');
    expect(usdSheetHtml).not.toContain('data-testid="hr-13th-month-toggle"');
    expect(usdSheetHtml).not.toContain('data-testid="hr-payroll-gl-reconcile-card"');
    expect(usdSheetHtml).not.toContain('VND');
    expect(usdSheetHtml).not.toContain('₫');

    // 2. Global JPY payroll overview uses 0-decimal formatting, hides VN close hub, zero VND leaks.
    const jpySummary: HrRunSummary = {
      id: RUN_JPY,
      legalEntityId: LE_ID,
      month: '2026-12',
      status: 'approved',
      workingDays: '22',
      approvedAt: '2026-12-20T00:00:00Z',
      lines: 2,
      refused: 0,
      currency: 'JPY',
      localizationPack: 'global',
      totals: {
        gross: '1000000',
        employeeInsurance: '0',
        taxableIncome: '1000000',
        pit: '100000',
        net: '900000',
        employerInsurance: '0',
        unionFee: '0',
        employerCost: '1000000',
      },
    };
    state.qc.setQueryData(['org', 'get', {}], {
      slug: 'tokyo-craft',
      localizationPack: 'global',
      countryCode: 'JP',
      baseCurrency: 'JPY',
    });
    state.qc.setQueryData(['me', 'get', {}], { orgs: [{ slug: 'tokyo-craft', role: 'owner' }] });
    state.qc.setQueryData(['hr', 'payroll', 'runs', 'list', { limit: 24 }], [jpySummary]);
    const jpyOverviewHtml = renderHtml(<HrPayrollContent orgSlug="tokyo-craft" />, {
      locale: 'en',
      currency: 'JPY',
    });
    expect(jpyOverviewHtml).toContain('900,000');
    expect(jpyOverviewHtml).toContain('JPY (0 dp)');
    expect(jpyOverviewHtml).toContain('data-testid="hr-global-payroll-close-panel"');
    expect(jpyOverviewHtml).not.toContain('data-testid="hr-payroll-close-hub-panel"');
    expect(jpyOverviewHtml).not.toContain('data-testid="hr-payroll-close-hub-skeleton"');
    expect(jpyOverviewHtml).not.toContain('VND');
    expect(jpyOverviewHtml).not.toContain('₫');

    // 3. Vietnam (vn) payroll sheet preserves VN statutory panels and VND formatting.
    state.qc.setQueryData(['hr', 'payroll', 'runs', 'sheet', { runId: RUN_VN }], makeSheet('vn', 'VND'));
    const vnSheetHtml = renderHtml(
      <Sheet
        runId={RUN_VN}
        approvedRuns={[]}
        onBack={() => undefined}
        orgSlug="hoa-mai"
        isOwnerOrAdmin={true}
        isGlobalOrg={false}
        orgCurrency="VND"
      />,
      { locale: 'vi', currency: 'VND' },
    );
    expect(vnSheetHtml).toContain('25.000.000');
    expect(vnSheetHtml).toContain('21.525.000');
    expect(vnSheetHtml).toContain('data-testid="hr-bank-file"');
    expect(vnSheetHtml).toContain('data-testid="hr-payroll-gl-reconcile-card"');
    expect(vnSheetHtml).not.toContain('data-testid="hr-global-payroll-close-panel"');

    // 4. /hr/declarations hides BHXH/PIT/filing pack in Global Mode; /hr/attendance holidays shows Global note.
    state.qc.setQueryData(['org', 'get', {}], {
      slug: 'acme-us',
      localizationPack: 'global',
      countryCode: 'US',
      baseCurrency: 'USD',
    });
    const declGlobalHtml = renderHtml(<HrDeclarationsContent orgSlug="acme-us" />, {
      locale: 'en',
      currency: 'USD',
    });
    expect(declGlobalHtml).toContain('data-testid="hr-declarations-global-hidden"');
    expect(declGlobalHtml).not.toContain('data-testid="hr-decl-kind"');
    expect(declGlobalHtml).not.toContain('data-testid="hr-filing-pack-card"');

    state.qc.setQueryData(['hr', 'attendance', 'holidays', 'list', { year: 2026, legalEntityId: LE_ID }], {
      year: 2026,
      holidays: [],
      overrides: [],
    });
    const globalHolidayHtml = renderHtml(
      <HrHolidayCalendarPanel legalEntityId={LE_ID} year={2026} isGlobalPack={true} />,
      { locale: 'en', currency: 'USD' },
    );
    expect(globalHolidayHtml).toContain('data-testid="hr-holiday-global-note"');
    expect(globalHolidayHtml).toContain('data-testid="hr-holiday-global-empty"');

    // 5. Deduction rules drawer renders USD empty state for admin and fails closed for member.
    const ruleList: HrGlobalDeductionRuleListResult = {
      legalEntityId: LE_ID,
      currency: 'USD',
      localizationPack: 'global',
      rules: [
        {
          id: RULE_1,
          legalEntityId: LE_ID,
          code: 'FED_TAX',
          label: 'Federal Withholding',
          kind: 'withholding_tax',
          calcMode: 'pct_of_gross',
          flatAmount: null,
          ratePct: '10',
          currency: 'USD',
          appliesToAll: true,
          employeeId: null,
          employeeName: null,
          active: true,
          note: null,
          createdBy: null,
          createdAt: '2026-12-01T00:00:00Z',
          updatedAt: '2026-12-01T00:00:00Z',
        },
      ],
      truncated: false,
    };
    const drawerHtml = renderHtml(
      <HrGlobalDeductionRulesDrawer
        open={true}
        onOpenChange={() => undefined}
        isOwnerOrAdmin={true}
        currency="USD"
        listOverride={ruleList}
      />,
      { locale: 'en', currency: 'USD' },
    );
    expect(drawerHtml).toContain('FED_TAX');
    expect(drawerHtml).toContain('max-md:min-h-11');
    expect(drawerHtml).not.toContain('VND');
    expect(
      renderHtml(
        <HrGlobalDeductionRulesDrawer
          open={true}
          onOpenChange={() => undefined}
          isOwnerOrAdmin={false}
          currency="USD"
          listOverride={ruleList}
        />,
        { locale: 'en', currency: 'USD' },
      ),
    ).toBe('');
  });

  it('verifies English payslip PDF & generic CSV triggers, Ly 3 badges (AI-on & AI-off), and zero Ask Ly / Hoi Ly (#1210)', async () => {
    const settlement: PayrollSettlement = {
      runId: RUN_USD,
      posting: { status: 'pending', proposalId: PROPOSAL_1 },
      payments: {
        net_pay: { status: 'none', proposalId: null },
        insurance: { status: 'none', proposalId: null },
        tax: { status: 'none', proposalId: null },
        union: { status: 'none', proposalId: null },
      },
    };

    // 1. Both AI-on and AI-off render all 3 Ly badges, PDF & CSV buttons, GL link, zero VND, zero Ask Ly / Hỏi Ly.
    for (const aiOn of [true, false]) {
      const html = renderHtml(
        <HrGlobalPayrollClosePanel
          runId={RUN_USD}
          month="2026-12"
          runStatus="approved"
          currency="USD"
          orgSlug="acme-us"
          isOwnerOrAdmin={true}
          lines={[{ id: LINE_USD, employeeName: 'Alice Morgan', kind: 'pay', status: 'calculated', net: '4500.00' }]}
          onOpenDeductionRules={() => undefined}
          briefOverride={makeBrief('USD', aiOn)}
          aiStatusOverride={{ aiStopped: !aiOn, aiBudgetSpent: false }}
          settlementOverride={settlement}
        />,
        { locale: 'en', currency: 'USD' },
      );
      expect(html).toContain('data-testid="hr-global-payslip-pdf-btn"');
      expect(html).toContain('data-testid="hr-global-csv-export-btn"');
      expect(html).toContain('data-testid="hr-global-gl-proposal-link"');
      expect(html).toContain('data-testid="hr-global-check-global_missing_payout_details"');
      expect(html).toContain('data-testid="hr-global-check-global_net_variance_outlier"');
      expect(html).toContain('data-testid="hr-global-check-global_vn_statutory_leak_guard"');
      expect(html).not.toContain('VND');
      expect(html).not.toContain('₫');
      expect(html).not.toMatch(/Ask Ly|Hỏi Ly|trợ lý Ly|assistant|chatbot/i);
    }

    // Non-admin fails closed on Global Close Panel.
    expect(
      renderHtml(
        <HrGlobalPayrollClosePanel
          runId={RUN_USD}
          month="2026-12"
          runStatus="approved"
          currency="USD"
          orgSlug="acme-us"
          isOwnerOrAdmin={false}
          briefOverride={makeBrief('USD', false)}
          settlementOverride={settlement}
        />,
        { locale: 'en', currency: 'USD' },
      ),
    ).toBe('');

    // 2. Interactive click on generic CSV export button invokes client.hr.payroll.bankFileExportCsv.
    state.bankCsvSpy.mockResolvedValue({
      runId: RUN_USD,
      month: '2026-12',
      currency: 'USD',
      filename: 'payroll-payout-2026-12-usd.csv',
      contentType: 'text/csv; charset=utf-8',
      rowCount: 1,
      missingBankCount: 0,
      totalAmount: '4500.00',
      csv: 'seq,employee_name,payout_reference,bank_identifier,currency,amount,payment_note\r\n1,Alice Morgan,US123,CHASUS33,USD,4500.00,Payroll 2026-12\r\n',
    });
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <OrgCurrencyProvider currency="USD">
              <HrGlobalPayrollClosePanel
                runId={RUN_USD}
                month="2026-12"
                runStatus="approved"
                currency="USD"
                orgSlug="acme-us"
                isOwnerOrAdmin={true}
                lines={[{ id: LINE_USD, employeeName: 'Alice Morgan', kind: 'pay', status: 'calculated', net: '4500.00' }]}
                onOpenDeductionRules={() => undefined}
                briefOverride={makeBrief('USD', false)}
                aiStatusOverride={{ aiStopped: true, aiBudgetSpent: false }}
                settlementOverride={settlement}
              />
            </OrgCurrencyProvider>
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    const csvBtn = container.querySelector('[data-testid="hr-global-csv-export-btn"]');
    expect(csvBtn).toBeTruthy();
    await act(async () => {
      csvBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(state.bankCsvSpy).toHaveBeenCalledWith(expect.objectContaining({ runId: RUN_USD }));
    expect(state.downloadTextSpy).toHaveBeenCalledWith(
      'payroll-payout-2026-12-usd.csv',
      'text/csv; charset=utf-8',
      expect.stringContaining('Alice Morgan'),
    );

    // 3. Self & admin English payslip PDF triggers for USD and JPY with zero VN statutory lines.
    state.qc.setQueryData(['hr', 'self', 'payslips', 'get', { lineId: LINE_USD }], makePayslip('global', 'USD'));
    const selfUsdHtml = renderHtml(
      <SelfPayslipDetail lineId={LINE_USD} onClose={() => undefined} isGlobalOrg={true} currency="USD" />,
      { locale: 'en', currency: 'USD' },
    );
    expect(selfUsdHtml).toContain('data-testid="hr-my-payslip-pdf-download"');
    expect(selfUsdHtml).toContain('$4,500.00');
    expect(selfUsdHtml).not.toMatch(/BHXH|VND|₫|Ask Ly|Hỏi Ly/i);

    state.qc.setQueryData(['hr', 'self', 'payslips', 'get', { lineId: LINE_JPY }], makePayslip('global', 'JPY'));
    const selfJpyHtml = renderHtml(
      <SelfPayslipDetail lineId={LINE_JPY} onClose={() => undefined} isGlobalOrg={true} currency="JPY" />,
      { locale: 'en', currency: 'JPY' },
    );
    expect(selfJpyHtml).toContain('data-testid="hr-my-payslip-pdf-download"');
    expect(selfJpyHtml).toContain('450,000');
    expect(selfJpyHtml).not.toContain('VND');

    state.qc.setQueryData(['hr', 'payroll', 'lines', 'payslip', { lineId: LINE_USD }], makePayslip('global', 'USD'));
    const adminSlipHtml = renderHtml(
      <Payslip lineId={LINE_USD} onClose={() => undefined} currency="USD" isGlobal={true} />,
      { locale: 'en', currency: 'USD' },
    );
    expect(adminSlipHtml).toContain('data-testid="hr-payslip-pdf-download"');
    expect(adminSlipHtml).toContain('$4,500.00');
    expect(adminSlipHtml).not.toContain('VND');
  });

  it('verifies interactive VyTasksRail watch routing, cross-org slug reset, viewer 403 fail-closed, and Vy-off parity', async () => {
    const draftWatch: HrActionFeedItem = {
      id: 'global-payroll-draft-open',
      category: 'global_payroll_draft_open',
      bucket: 'attention',
      count: 1,
      dueDate: null,
      daysRemaining: null,
      severity: 'warn',
      href: '/hr/payroll',
      tabHint: 'global_close',
    };
    const bankWatch: HrActionFeedItem = {
      id: 'global-payroll-missing-payout-details',
      category: 'global_payroll_missing_payout_details',
      bucket: 'attention',
      count: 2,
      dueDate: null,
      daysRemaining: null,
      severity: 'warn',
      href: '/hr/employees',
    };

    expect(hrWatchStatus(draftWatch)).toBe('readyForReview');
    expect(hrWatchStatus(bankWatch)).toBe('needsInput');
    expect(hrWatchHref(draftWatch)).toBe('/hr/payroll?tab=global_close');
    expect(hrWatchHref(bankWatch)).toBe('/hr/payroll?tab=global_close');
    expect(resolvePayrollTabParam('?tab=global_close')).toBe('payroll');
    expect(safeHrHref('/hr/payroll?tab=global_close')).toBe('/hr/payroll?tab=global_close');
    expect(safeHrHref('https://evil.example/hr/payroll')).toBeNull();
    expect(safeHrHref('javascript:alert(1)')).toBeNull();

    const mapped = hrWatchesToTasks([draftWatch, bankWatch], {
      ownerName: 'Ly',
      title: (id) => enMessages.hrEmployees.actionFeed.items[id],
      count: (n) => `${n} items`,
      due: (d) => `Due ${d}`,
      noDue: 'No due date',
      sourceType: 'HR',
      openStep: 'Open Global Payroll',
    });
    expect(mapped.map((m) => ({ id: m.id, href: m.href, status: m.status, owner: m.owner }))).toEqual([
      {
        id: `${HR_WATCH_ID_PREFIX}global-payroll-draft-open`,
        href: '/hr/payroll?tab=global_close',
        status: 'readyForReview',
        owner: 'Ly',
      },
      {
        id: `${HR_WATCH_ID_PREFIX}global-payroll-missing-payout-details`,
        href: '/hr/payroll?tab=global_close',
        status: 'needsInput',
        owner: 'Ly',
      },
    ]);

    // 1. Interactive VyWorkspacePage 1-click navigation for org 'acme-us'.
    state.slug = 'acme-us';
    state.hrActionFeed = { items: [draftWatch, bankWatch] };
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
    const buttons = container.querySelectorAll('[data-testid="vy-rail-hr-watch"]');
    expect(buttons).toHaveLength(2);
    await act(async () => {
      buttons[0]!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      buttons[1]!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(state.navigated).toEqual([
      { href: '/acme-us/hr/payroll?tab=global_close' },
      { href: '/acme-us/hr/payroll?tab=global_close' },
    ]);

    // 2. Cross-org switch to 'tokyo-craft' updates deep-link prefix immediately (never leaks /acme-us/).
    state.navigated = [];
    state.slug = 'tokyo-craft';
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <VyWorkspacePage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    const switchedButtons = container.querySelectorAll('[data-testid="vy-rail-hr-watch"]');
    expect(switchedButtons.length).toBeGreaterThanOrEqual(1);
    await act(async () => {
      switchedButtons[0]!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(state.navigated[0]?.href).toBe('/tokyo-craft/hr/payroll?tab=global_close');

    // 3. Viewer 403 fails closed with 0 watches rendered.
    await domHarness.teardownScopedDom();
    state.qc.clear();
    state.navigated = [];
    state.hrActionFeed = null;
    const body403 = domHarness.installScopedDom();
    const container403 = new FakeDomNode(1, 'div');
    body403.appendChild(container403);
    const root403 = createRoot(container403 as unknown as Element);
    domHarness.setMountedRoot(root403);

    await act(async () => {
      root403.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <VyWorkspacePage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    for (let i = 0; i < 30; i += 1) {
      const feedState = state.qc.getQueryState(['hr', 'today', 'actionFeed', { windowDays: 30 }]);
      if (feedState?.status === 'error') break;
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(state.qc.getQueryState(['hr', 'today', 'actionFeed', { windowDays: 30 }])?.status).toBe('error');
    expect(container403.querySelectorAll('[data-testid="vy-rail-hr-watch"]')).toHaveLength(0);

    // 4. AI/Vy off (canUseVy = false) still renders deterministic Global payroll watches.
    await domHarness.teardownScopedDom();
    state.qc.clear();
    state.navigated = [];
    state.slug = 'acme-us';
    state.canUseVy = false;
    state.hrActionFeed = { items: [draftWatch] };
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
    expect(state.navigated).toEqual([{ href: '/acme-us/hr/payroll?tab=global_close' }]);
  });

  it('enforces #1210 Vy-only compliance, zero em/en dashes, full vi/en i18n key & placeholder parity across Stage 40 Web files', () => {
    for (const rel of STAGE_40_HR_WEB_FILES) {
      const code = stripJsComments(readFileSync(join(APP_ROOT, rel), 'utf8'));
      expect(code, `${rel} must not contain Hoi Ly / Ask Ly / coworker chat (#1210)`).not.toMatch(
        /Hỏi Ly|Ask Ly|trợ lý Ly|assistant Ly|coworker-chat-drawer|ly-chat-drawer|chatbot/i,
      );
      expect(code, `${rel} must not contain Unicode em/en dashes`).not.toMatch(/[\u2014\u2013]/);
    }

    const groups: ReadonlyArray<{ name: string; viObj: unknown; enObj: unknown }> = [
      {
        name: 'hrPayroll.globalDeductionRules',
        viObj: viMessages.hrPayroll.globalDeductionRules,
        enObj: enMessages.hrPayroll.globalDeductionRules,
      },
      {
        name: 'hrPayroll.globalClose',
        viObj: viMessages.hrPayroll.globalClose,
        enObj: enMessages.hrPayroll.globalClose,
      },
      {
        name: 'hrAttendance.holidayCalendar',
        viObj: viMessages.hrAttendance.holidayCalendar,
        enObj: enMessages.hrAttendance.holidayCalendar,
      },
      {
        name: 'hrEmployees.actionFeed.stage40',
        viObj: {
          items: {
            'global-payroll-draft-open': viMessages.hrEmployees.actionFeed.items['global-payroll-draft-open'],
            'global-payroll-missing-payout-details':
              viMessages.hrEmployees.actionFeed.items['global-payroll-missing-payout-details'],
          },
          brief: {
            globalPayrollDraftOpen: viMessages.hrEmployees.actionFeed.brief.globalPayrollDraftOpen,
            globalPayrollMissingPayoutDetails:
              viMessages.hrEmployees.actionFeed.brief.globalPayrollMissingPayoutDetails,
          },
        },
        enObj: {
          items: {
            'global-payroll-draft-open': enMessages.hrEmployees.actionFeed.items['global-payroll-draft-open'],
            'global-payroll-missing-payout-details':
              enMessages.hrEmployees.actionFeed.items['global-payroll-missing-payout-details'],
          },
          brief: {
            globalPayrollDraftOpen: enMessages.hrEmployees.actionFeed.brief.globalPayrollDraftOpen,
            globalPayrollMissingPayoutDetails:
              enMessages.hrEmployees.actionFeed.brief.globalPayrollMissingPayoutDetails,
          },
        },
      },
    ];

    let totalVi = 0;
    let withDiacritics = 0;
    for (const g of groups) {
      const viMap = collectLeafStrings(g.viObj);
      const enMap = collectLeafStrings(g.enObj);
      expect([...viMap.keys()].sort(), `${g.name} key parity`).toEqual([...enMap.keys()].sort());
      expect(viMap.size, `${g.name} non-empty`).toBeGreaterThan(0);

      for (const [key, viVal] of viMap.entries()) {
        const enVal = enMap.get(key)!;
        totalVi += 1;
        if (VI_DIACRITIC_RE.test(viVal)) withDiacritics += 1;
        expect(viVal.trim().length, `${g.name}.${key} vi non-empty`).toBeGreaterThan(0);
        expect(enVal.trim().length, `${g.name}.${key} en non-empty`).toBeGreaterThan(0);
        expect(extractPlaceholders(viVal), `${g.name}.${key} placeholder parity`).toEqual(
          extractPlaceholders(enVal),
        );
        expect(viVal, `${g.name}.${key} vi no dash`).not.toMatch(/[\u2014\u2013]/);
        expect(enVal, `${g.name}.${key} en no dash`).not.toMatch(/[\u2014\u2013]/);
        expect(viVal, `${g.name}.${key} vi diacritics`).not.toMatch(ASCII_STRIPPED_VI_RE);
        expect(viVal, `${g.name}.${key} vi #1210`).not.toMatch(/Hỏi Ly|Ask Ly|trợ lý|chatbot/i);
        expect(enVal, `${g.name}.${key} en #1210`).not.toMatch(/Hỏi Ly|Ask Ly|assistant|chatbot/i);
      }
    }
    expect(withDiacritics / totalVi).toBeGreaterThanOrEqual(0.85);
  });
});
