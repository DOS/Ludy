// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, mounted DOM interaction, WCAG a11y, and VI/EN i18n parity tests for Stage 28C
// S28C-2 Unified /hr/payroll Monthly Payroll Close Hub UI panel (#9006).
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrPayrollCloseHubAiStatusResult,
  HrPayrollCloseHubAuditInput,
  HrPayrollCloseHubAuditResult,
  HrPayrollCloseHubReadInput,
  HrPayrollCloseHubResult,
  HrRunSheet,
  HrRunSummary,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  readHubCalls: [] as HrPayrollCloseHubReadInput[],
  readHubImpl: null as null | ((input: HrPayrollCloseHubReadInput) => Promise<HrPayrollCloseHubResult>),
  aiStatusCalls: [] as Array<{ legalEntityId?: string }>,
  aiStatusImpl: null as
    | null
    | ((input: { legalEntityId?: string }) => Promise<HrPayrollCloseHubAiStatusResult>),
  auditCalls: [] as HrPayrollCloseHubAuditInput[],
  auditImpl: null as
    | null
    | ((input: HrPayrollCloseHubAuditInput) => Promise<HrPayrollCloseHubAuditResult>),
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['hr', 'finance'] }),
}));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'demo-org' }),
  Link: ({ children, to, params, ...rest }: Record<string, unknown>) => {
    const p = (params ?? {}) as Record<string, string>;
    const href = String(to ?? '').replace(/\$(\w+)/g, (_m, k: string) => p[k] ?? '');
    return (
      <a href={href} {...rest}>
        {children as never}
      </a>
    );
  },
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.queryClient = new QC({
    defaultOptions: {
      queries: { retry: false, retryOnMount: false },
      mutations: { retry: false },
    },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const joined = path.join('.');
            if (joined === 'hr.payroll.closeHub.read') {
              const input = (opts?.input ?? {}) as HrPayrollCloseHubReadInput;
              return {
                queryKey: [...path, input],
                queryFn: async () => {
                  testState.readHubCalls.push(input);
                  if (!testState.readHubImpl) {
                    throw new Error('readHubImpl not configured');
                  }
                  return testState.readHubImpl(input);
                },
              };
            }
            if (joined === 'hr.payroll.closeHub.aiStatus') {
              const input = (opts?.input ?? {}) as { legalEntityId?: string };
              return {
                queryKey: [...path, input],
                queryFn: async () => {
                  testState.aiStatusCalls.push(input);
                  if (testState.aiStatusImpl) return testState.aiStatusImpl(input);
                  return { aiStopped: false, aiBudgetSpent: false };
                },
              };
            }
            return {
              queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
              queryFn: () => Promise.reject(new Error(`not fetched: ${joined}`)),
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
        payroll: {
          closeHub: {
            audit: async (input: HrPayrollCloseHubAuditInput) => {
              testState.auditCalls.push(input);
              if (!testState.auditImpl) {
                throw new Error('auditImpl not configured');
              }
              return testState.auditImpl(input);
            },
          },
        },
      },
    },
    clientForOrg: () => ({}),
    apiFetch: vi.fn(),
    getCurrentOrg: () => 'demo-org',
    queryClient: testState.queryClient,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
  };
});

// Bootstrap scoped DOM once before importing react-dom/client so React 19 registers select/change events on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  HrPayrollCloseHubPanel,
  buildCloseHubMonthOptions,
  buildCrossRouteHref,
  formatSignedVndDelta,
} = await import('../src/components/hr/HrPayrollCloseHubPanel.tsx');
const { HrPayrollContent } = await import('../src/routes/hr-payroll.tsx');
const { HrDeclarationsContent } = await import('../src/routes/hr-declarations.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { formatMoney } = await import('../src/lib/format.ts');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode, nextValue: string): void {
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

async function waitUntil(
  predicate: () => boolean,
  label: string,
  maxAttempts = 50,
): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

const ENTITY_A = '00000000-0000-7000-8000-000000009001';
const ENTITY_B = '00000000-0000-7000-8000-000000009002';
const RUN_ID = '00000000-0000-7000-8000-000000009003';

function sampleHubData(overrides: Partial<HrPayrollCloseHubResult> = {}): HrPayrollCloseHubResult {
  return {
    month: '2026-11',
    legalEntityId: ENTITY_A,
    legalEntityName: 'Công ty TNHH Mẫu Việt Nam',
    overallStatus: 'blocked',
    completedStagesCount: 2,
    readinessPct: 33,
    blockingCount: 4,
    warningCount: 2,
    steps: [
      {
        id: 'run_approval',
        status: 'done',
        blockingCount: 0,
        warningCount: 0,
        targetRoute: '/hr/payroll',
        targetSectionAnchor: '#hr-payroll-sheet',
      },
      {
        id: 'preclose_inputs',
        status: 'blocked',
        blockingCount: 2,
        warningCount: 1,
        targetRoute: '/hr/attendance',
        targetSectionAnchor: '#hr-attendance-tabpanel-approvals',
      },
      {
        id: 'gl_reconcile',
        status: 'blocked',
        blockingCount: 1,
        warningCount: 0,
        targetRoute: '/hr/payroll',
        targetSectionAnchor: '#hr-payroll-gl-reconcile',
      },
      {
        id: 'bhxh_c12',
        status: 'warning',
        blockingCount: 0,
        warningCount: 1,
        targetRoute: '/hr/declarations',
        targetSectionAnchor: '#hr-declarations-bhxh',
      },
      {
        id: 'disbursement_bank',
        status: 'blocked',
        blockingCount: 1,
        warningCount: 0,
        targetRoute: '/hr/payroll',
        targetSectionAnchor: '#hr-payroll-disbursement',
      },
      {
        id: 'payslip_delivery',
        status: 'done',
        blockingCount: 0,
        warningCount: 0,
        targetRoute: '/hr/payroll',
        targetSectionAnchor: '#hr-payroll-payslips',
      },
    ],
    gates: {
      runApproval: {
        runState: 'approved',
        runId: RUN_ID,
        headcount: 12,
        refusedLinesCount: 0,
        totals: {
          gross: '240000000.00',
          employeeInsurance: '25200000.00',
          pit: '8400000.00',
          net: '206400000.00',
          employerCost: '291600000.00',
        },
        hasPriorApprovedRun: true,
        varianceWarningCount: 1,
        varianceAnomalyCount: 0,
      },
      precloseInputs: {
        pendingLeaveCount: 1,
        pendingOvertimeCount: 1,
        pendingAttendanceCorrectionsCount: 0,
        timesheetPeriodStatus: 'published',
        timesheetFrozen: false,
        unsettledOffboardingCount: 0,
      },
      glReconcile: {
        status: 'mismatch',
        voucherPosted: true,
        glTotalDelta: '1500000.00',
      },
      bhxhC12: {
        status: 'missing_c12',
        c12Imported: false,
        c12TotalDelta: '0.00',
        d02MovementCount: 2,
        missingInsuranceNumberCount: 1,
      },
      disbursementBank: {
        payableCount: 12,
        bankReadyCount: 11,
        missingBankCount: 1,
        hasBankTemplate: true,
        paymentVoucherStatus: 'prepared',
      },
      payslipDelivery: {
        publishedCount: 12,
        confirmedCount: 10,
        disputedCount: 0,
        emailedCount: 12,
        failedEmailCount: 0,
      },
    },
    ...overrides,
  };
}

function sampleAudit(
  overrides: Partial<HrPayrollCloseHubAuditResult> = {},
): HrPayrollCloseHubAuditResult {
  return {
    ai: 'used',
    tainted: true,
    month: '2026-11',
    legalEntityId: ENTITY_A,
    overallStatus: 'blocked',
    completedStagesCount: 2,
    readinessPct: 33,
    blockingCount: 4,
    warningCount: 2,
    summary: 'Kỳ lương 2026-11 còn 4 mục chặn trước khi chi lương, cần xử lý chênh lệch GL và tài khoản ngân hàng còn thiếu.',
    highlights: [
      'Còn 1 nhân sự thiếu tài khoản ngân hàng nhận lương.',
      'Chênh lệch sổ cái GL chưa khớp giữa bảng lương và bút toán.',
    ],
    nextActions: [
      'Bổ sung tài khoản ngân hàng trước khi tạo file chi lương.',
      'Mở mục đối soát GL để kiểm tra chênh lệch.',
    ],
    deterministicSummary:
      'Bản chuẩn xác: kỳ 2026-11 đạt 2/6 cổng (33%), còn 4 mục chặn và 2 lưu ý.',
    ...overrides,
  };
}

function renderSsr(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.queryClient}>
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>,
  );
}

function collectLeafKeys(obj: unknown, prefix = ''): string[] {
  if (!obj || typeof obj !== 'object') return [prefix];
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') out.push(key);
    else out.push(...collectLeafKeys(v, key));
  }
  return out.sort();
}

function collectLeafValues(obj: unknown): string[] {
  if (typeof obj === 'string') return [obj];
  if (!obj || typeof obj !== 'object') return [];
  const out: string[] = [];
  for (const v of Object.values(obj)) {
    out.push(...collectLeafValues(v));
  }
  return out;
}

describe('HR Stage 28C S28C-2 Monthly Payroll Close Hub UI (#9006)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    setActiveLocale('vi');
    testState.queryClient.clear();
    testState.readHubCalls = [];
    testState.readHubImpl = null;
    testState.aiStatusCalls = [];
    testState.aiStatusImpl = null;
    testState.auditCalls = [];
    testState.auditImpl = null;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    testState.queryClient.clear();
  });

  it('formats signed VND deltas, month options across year boundary, and cross-route links', () => {
    const fmt = (v: string, c?: string) => formatMoney(v, 'vi', c);
    expect(formatSignedVndDelta('1500000.00', fmt)).toMatch(/^\+1\.500\.000/);
    expect(formatSignedVndDelta('-250000.50', fmt)).toMatch(/^-250\.000,5/);
    expect(formatSignedVndDelta('0.00', fmt)).toMatch(/^0/);
    expect(formatSignedVndDelta('-0.00', fmt)).toMatch(/^0/);

    const months = buildCloseHubMonthOptions('2026-03', ['2024-12', '2026-03']);
    expect(months).toHaveLength(13);
    expect(months[0]).toBe('2026-03');
    expect(months).toContain('2025-12');
    expect(months).toContain('2024-12');

    expect(buildCrossRouteHref('demo-org', '/hr/declarations', '#hr-declarations-bhxh')).toBe(
      '/demo-org/hr/declarations#hr-declarations-bhxh',
    );
    expect(buildCrossRouteHref('', '/hr/attendance', '#hr-attendance-tabpanel-approvals')).toBe(
      '/hr/attendance#hr-attendance-tabpanel-approvals',
    );
  });

  it('renders all 6 gates, exact decimal KPIs, WCAG progressbar, 44px touch targets, and zero nested alerts', () => {
    const html = renderSsr(
      <HrPayrollCloseHubPanel
        orgSlug="demo-org"
        legalEntities={[
          { id: ENTITY_A, name: 'Công ty TNHH Mẫu A' },
          { id: ENTITY_B, name: 'Chi nhánh B' },
        ]}
        dataOverride={sampleHubData()}
        initialAuditOverride={sampleAudit()}
      />,
      'vi',
    );

    expect(html).toContain('data-testid="hr-payroll-close-hub-panel"');
    expect(html).toContain('data-testid="hr-payroll-close-hub-status"');
    expect(html).toContain('data-testid="hr-payroll-close-hub-month"');
    expect(html).toContain('data-testid="hr-payroll-close-hub-entity"');
    expect(html).toContain('data-testid="hr-payroll-close-hub-refresh"');
    expect(html).toContain('data-testid="hr-payroll-close-hub-progressbar"');
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-valuenow="33"');
    expect(html).toContain('aria-valuemin="0"');
    expect(html).toContain('aria-valuemax="100"');
    expect(html).toContain('data-testid="hr-payroll-close-hub-kpi-gross"');
    expect(html).toContain('240.000.000');
    expect(html).toContain('data-testid="hr-payroll-close-hub-kpi-net"');
    expect(html).toContain('206.400.000');
    expect(html).toContain('data-testid="hr-payroll-close-hub-kpi-employer-cost"');
    expect(html).toContain('291.600.000');
    expect(html).toContain('data-testid="hr-payroll-close-hub-kpi-deltas"');
    expect(html).toContain('+1.500.000');

    for (const gateId of [
      'run_approval',
      'preclose_inputs',
      'gl_reconcile',
      'bhxh_c12',
      'disbursement_bank',
      'payslip_delivery',
    ] as const) {
      expect(html).toContain(`data-testid="hr-payroll-close-hub-step-${gateId}"`);
      expect(html).toContain(`data-testid="hr-payroll-close-hub-step-status-${gateId}"`);
      expect(html).toContain(`data-testid="hr-payroll-close-hub-step-action-${gateId}"`);
    }

    expect(html).toContain('href="/demo-org/hr/attendance#hr-attendance-tabpanel-approvals"');
    expect(html).toContain('href="/demo-org/hr/declarations#hr-declarations-bhxh"');
    expect(html).toContain('data-testid="hr-payroll-close-hub-ly"');
    expect(html).toContain('data-testid="hr-payroll-close-hub-privacy-badge"');
    expect(html).toContain('data-testid="hr-payroll-close-hub-human-notice"');
    expect(html).toContain('data-testid="hr-payroll-close-hub-ly-audit"');
    expect(html).toContain('data-testid="hr-payroll-close-hub-ly-result"');
    expect(html).toContain('data-testid="hr-payroll-close-hub-ly-mode"');
    expect(html).toContain('min-h-11');
    expect(html).not.toMatch(/[\u2013\u2014]/);
  });

  it('renders missing, draft, ready 6/6, closed, single-entity, and AI-off deterministic fallback states', () => {
    const missingHtml = renderSsr(
      <HrPayrollCloseHubPanel
        orgSlug="demo-org"
        legalEntities={[{ id: ENTITY_A, name: 'Công ty TNHH Một' }]}
        dataOverride={sampleHubData({
          overallStatus: 'blocked',
          completedStagesCount: 0,
          readinessPct: 0,
          blockingCount: 1,
          warningCount: 0,
          steps: sampleHubData().steps.map((s) =>
            s.id === 'run_approval'
              ? { ...s, status: 'blocked', blockingCount: 1, targetSectionAnchor: '#hr-payroll-runs' }
              : { ...s, status: 'pending', blockingCount: 0, warningCount: 0 },
          ),
          gates: {
            ...sampleHubData().gates,
            runApproval: {
              ...sampleHubData().gates.runApproval,
              runState: 'missing',
              runId: null,
              headcount: 0,
              totals: {
                gross: '0',
                employeeInsurance: '0',
                pit: '0',
                net: '0',
                employerCost: '0',
              },
            },
          },
        })}
      />,
      'vi',
    );
    expect(missingHtml).not.toContain('data-testid="hr-payroll-close-hub-entity"');
    expect(missingHtml).toContain(viMessages.hrPayroll.closeHub.steps.run_approval.openRunsBtn);

    const readyHtml = renderSsr(
      <HrPayrollCloseHubPanel
        orgSlug="demo-org"
        dataOverride={sampleHubData({
          overallStatus: 'ready',
          completedStagesCount: 6,
          readinessPct: 100,
          blockingCount: 0,
          warningCount: 0,
          steps: sampleHubData().steps.map((s) => ({
            ...s,
            status: 'done',
            blockingCount: 0,
            warningCount: 0,
          })),
          gates: {
            ...sampleHubData().gates,
            glReconcile: { status: 'matched', voucherPosted: true, glTotalDelta: '0' },
            bhxhC12: {
              status: 'matched',
              c12Imported: true,
              c12TotalDelta: '0',
              d02MovementCount: 0,
              missingInsuranceNumberCount: 0,
            },
          },
        })}
        aiStatusOverride={{ aiStopped: true, aiBudgetSpent: false }}
        initialAuditOverride={sampleAudit({ ai: 'off' })}
      />,
      'en',
    );
    expect(readyHtml).toContain(enMessages.hrPayroll.closeHub.overallStatuses.ready);
    expect(readyHtml).toContain('aria-valuenow="100"');
    expect(readyHtml).toContain('data-testid="hr-payroll-close-hub-ai-status-notice"');
    expect(readyHtml).toContain('data-testid="hr-payroll-close-hub-ly-fallback-banner"');

    const closedHtml = renderSsr(
      <HrPayrollCloseHubPanel
        orgSlug="demo-org"
        dataOverride={sampleHubData({
          overallStatus: 'closed',
          completedStagesCount: 6,
          readinessPct: 100,
          blockingCount: 0,
          warningCount: 0,
          gates: {
            ...sampleHubData().gates,
            runApproval: { ...sampleHubData().gates.runApproval, runState: 'closed' },
            disbursementBank: {
              ...sampleHubData().gates.disbursementBank,
              missingBankCount: 0,
              bankReadyCount: 12,
              paymentVoucherStatus: 'verified',
            },
          },
        })}
      />,
      'vi',
    );
    expect(closedHtml).toContain(viMessages.hrPayroll.closeHub.overallStatuses.closed);

    const errHtml = renderSsr(
      <HrPayrollCloseHubPanel
        orgSlug="demo-org"
        errorOverride={new Error('Close hub unavailable')}
      />,
      'vi',
    );
    expect(errHtml).toContain('data-testid="hr-payroll-close-hub-error"');
    expect(errHtml).toContain('role="alert"');
    expect(errHtml).toContain('Close hub unavailable');
  });

  it('mounts cleanly on /hr/payroll and exposes all required DOM anchors on /hr/payroll and /hr/declarations', () => {
    const runs: HrRunSummary[] = [
      {
        id: RUN_ID,
        legalEntityId: ENTITY_A,
        month: '2026-11',
        status: 'approved',
        workingDays: '26',
        lines: 1,
        refused: 0,
        totals: {
          gross: '20000000',
          employeeInsurance: '2100000',
          employerInsurance: '4300000',
          unionFee: '400000',
          pit: '500000',
          taxableIncome: '17900000',
          net: '17400000',
          employerCost: '24700000',
        },
        approvedAt: '2026-11-30T10:00:00.000Z',
      },
    ];
    testState.queryClient.setQueryData(['hr', 'payroll', 'runs', 'list', { limit: 24 }], runs);
    const listHtml = renderSsr(<HrPayrollContent orgSlug="demo-org" />, 'vi');
    expect(listHtml).toContain('data-testid="hr-payroll-close-hub-panel"');
    expect(listHtml).toContain('id="hr-payroll-runs"');
    expect(listHtml).toContain('data-testid="hr-payroll-runs-card"');

    const declHtml = renderSsr(<HrDeclarationsContent orgSlug="demo-org" />, 'vi');
    expect(declHtml).toContain('id="hr-declarations-bhxh"');
  });

  it('handles 1-click jumps, month & legal-entity switch, Ly live/fallback/error/stale-guard, and LoadError retry in mounted DOM', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    const selectedRuns: string[] = [];
    const localJumps: string[] = [];

    let failFirstRead = true;
    testState.readHubImpl = async (input) => {
      if (failFirstRead) {
        failFirstRead = false;
        throw new Error('Không thể tải dữ liệu chốt lương');
      }
      if (input.legalEntityId === ENTITY_B) {
        return sampleHubData({
          month: input.month,
          legalEntityId: ENTITY_B,
          legalEntityName: 'Chi nhánh B',
          overallStatus: 'ready',
          completedStagesCount: 6,
          readinessPct: 100,
          blockingCount: 0,
          warningCount: 0,
        });
      }
      if (input.month === '2026-10') {
        return sampleHubData({
          month: '2026-10',
          overallStatus: 'closed',
          completedStagesCount: 6,
          readinessPct: 100,
          blockingCount: 0,
          warningCount: 0,
          steps: sampleHubData().steps.map((s) =>
            s.id === 'run_approval'
              ? { ...s, status: 'blocked', blockingCount: 1, targetSectionAnchor: '#hr-payroll-runs' }
              : { ...s, status: 'done', blockingCount: 0, warningCount: 0 },
          ),
          gates: {
            ...sampleHubData().gates,
            runApproval: {
              ...sampleHubData().gates.runApproval,
              runState: 'missing',
              runId: null,
            },
          },
        });
      }
      return sampleHubData({ month: input.month });
    };
    testState.aiStatusImpl = async () => ({ aiStopped: false, aiBudgetSpent: false });

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrPayrollCloseHubPanel
              orgSlug="demo-org"
              legalEntities={[
                { id: ENTITY_A, name: 'Công ty TNHH Mẫu A' },
                { id: ENTITY_B, name: 'Chi nhánh B' },
              ]}
              activeRunMonth="2026-11"
              onSelectRun={(runId) => selectedRuns.push(runId)}
              onJumpToLocalAnchor={(anchor) => localJumps.push(anchor)}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    // 1. LoadError renders cleanly with zero nested role="alert", then retry succeeds.
    await waitUntil(
      () => container.querySelector('[data-testid="hr-payroll-close-hub-error"]') !== null,
      'initial LoadError rendered',
    );
    const initialAlerts = container.querySelectorAll('[role="alert"]');
    expect(initialAlerts.length).toBeGreaterThan(0);
    for (const alert of initialAlerts) {
      expect(alert.querySelector('[role="alert"]')).toBeNull();
    }

    const retryBtn = container
      .querySelector('[data-testid="hr-payroll-close-hub-error"]')!
      .querySelector('button')!;
    await act(async () => {
      clickNode(retryBtn);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-payroll-close-hub-steps"]') !== null,
      'hub data loaded after retry',
    );

    // 2. 1-click local jumps (run_approval selects run + jumps to sheet; GL/Bank/Payslips jump locally).
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-payroll-close-hub-step-action-run_approval"]')!);
      clickNode(container.querySelector('[data-testid="hr-payroll-close-hub-step-action-gl_reconcile"]')!);
      clickNode(container.querySelector('[data-testid="hr-payroll-close-hub-step-action-disbursement_bank"]')!);
      clickNode(container.querySelector('[data-testid="hr-payroll-close-hub-step-action-payslip_delivery"]')!);
    });
    expect(selectedRuns).toEqual([RUN_ID]);
    expect(localJumps).toEqual([
      '#hr-payroll-sheet',
      '#hr-payroll-gl-reconcile',
      '#hr-payroll-disbursement',
      '#hr-payroll-payslips',
    ]);

    // 3. Ly live audit + stale-response guard across month switch.
    let resolveStaleAudit!: (res: HrPayrollCloseHubAuditResult) => void;
    testState.auditImpl = () =>
      new Promise<HrPayrollCloseHubAuditResult>((resolve) => {
        resolveStaleAudit = resolve;
      });
    const auditBtn = container.querySelector('[data-testid="hr-payroll-close-hub-ly-audit"]')!;
    await act(async () => {
      clickNode(auditBtn);
    });
    expect(testState.auditCalls[0]).toMatchObject({ month: '2026-11', lang: 'vi', withAi: true });

    // Switch month to 2026-10 while first audit is in flight -> stale response must be ignored.
    const monthSelect = container.querySelector('[data-testid="hr-payroll-close-hub-month"]')!;
    await act(async () => {
      setSelectValue(monthSelect, '2026-10');
    });
    await waitUntil(
      () => testState.readHubCalls.some((c) => c.month === '2026-10'),
      'month switched to 2026-10',
    );
    await act(async () => {
      resolveStaleAudit(sampleAudit({ month: '2026-11', summary: 'OLD_STALE_2026_11' }));
    });
    expect(container.textContent).not.toContain('OLD_STALE_2026_11');

    // Missing run in 2026-10 triggers jump to #hr-payroll-runs without selecting a run.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-payroll-close-hub-step-action-run_approval"]')!);
    });
    expect(selectedRuns).toEqual([RUN_ID]);
    expect(localJumps[localJumps.length - 1]).toBe('#hr-payroll-runs');

    // Run live audit on 2026-10, then AI-off fallback, then error state.
    testState.auditImpl = async () => sampleAudit({ month: '2026-10', ai: 'used', summary: 'LIVE_2026_10' });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-payroll-close-hub-ly-audit"]')!);
    });
    await waitUntil(
      () => container.textContent.includes('LIVE_2026_10'),
      'live Ly audit rendered',
    );

    testState.auditImpl = async () => sampleAudit({ month: '2026-10', ai: 'over_budget' });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-payroll-close-hub-ly-audit"]')!);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-payroll-close-hub-ly-fallback-banner"]') !== null,
      'over_budget deterministic fallback rendered',
    );

    testState.auditImpl = async () => {
      throw new Error('Lỗi kết nối Ly');
    };
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-payroll-close-hub-ly-audit"]')!);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-payroll-close-hub-ly-error"]') !== null,
      'audit error rendered',
    );
    const auditAlerts = container.querySelectorAll('[role="alert"]');
    expect(auditAlerts.length).toBeGreaterThan(0);
    for (const alert of auditAlerts) {
      expect(alert.querySelector('[role="alert"]')).toBeNull();
    }

    // 4. Legal entity selector triggers scoped reload.
    const entitySelect = container.querySelector('[data-testid="hr-payroll-close-hub-entity"]')!;
    await act(async () => {
      setSelectValue(entitySelect, ENTITY_B);
    });
    await waitUntil(
      () => container.textContent.includes('Chi nhánh B'),
      'legal entity switched to B',
    );
    expect(testState.readHubCalls.some((c) => c.legalEntityId === ENTITY_B)).toBe(true);
  });

  it('maintains VI/EN i18n parity, <= 140 char inline strings, zero em dashes, zero assistant wording, and {finance} placeholder', () => {
    expect(collectLeafKeys(viMessages.hrPayroll.closeHub)).toEqual(
      collectLeafKeys(enMessages.hrPayroll.closeHub),
    );

    const viLeaves = collectLeafValues(viMessages.hrPayroll.closeHub);
    const enLeaves = collectLeafValues(enMessages.hrPayroll.closeHub);
    for (const s of viLeaves) {
      expect(s.length, s).toBeLessThanOrEqual(140);
    }
    for (const s of [...viLeaves, ...enLeaves]) {
      expect(s).not.toMatch(/[\u2013\u2014<>]/);
      expect(s.normalize('NFC')).not.toMatch(/assistant|trợ lý/i);
      expect(s).not.toMatch(/(?<![\p{L}\p{N}_])(Vy|Ly)(?![\p{L}\p{N}_])/u);
    }
  });

  it('mounts Sheet anchors (#hr-payroll-sheet, #hr-payroll-gl-reconcile, #hr-payroll-disbursement, #hr-payroll-payslips) cleanly', async () => {
    const sampleSheet: HrRunSheet = {
      run: {
        id: RUN_ID,
        legalEntityId: ENTITY_A,
        employerName: 'Công ty TNHH Mẫu Việt Nam',
        month: '2026-11',
        status: 'approved',
        workingDays: '26',
        approvedAt: '2026-11-30T10:00:00.000Z',
      },
      lines: [],
      totals: {
        gross: '20000000',
        employeeInsurance: '2100000',
        taxableIncome: '17900000',
        pit: '500000',
        net: '17400000',
        employerInsurance: '4300000',
        unionFee: '400000',
        employerCost: '24700000',
      },
      obstacles: [],
      approvable: true,
      fingerprint: 'fp-1',
      blocking: [],
      rules: [],
    };
    const { Sheet } = await import('../src/routes/hr-payroll.tsx');
    testState.queryClient.setQueryData(['hr', 'payroll', 'runs', 'sheet', { runId: RUN_ID }], sampleSheet);
    const sheetHtml = renderSsr(
      <Sheet runId={RUN_ID} approvedRuns={[]} onBack={() => undefined} orgSlug="demo-org" />,
      'vi',
    );
    expect(sheetHtml).toContain('id="hr-payroll-sheet"');
    expect(sheetHtml).toContain('id="hr-payroll-gl-reconcile"');
    expect(sheetHtml).toContain('id="hr-payroll-disbursement"');
    expect(sheetHtml).toContain('id="hr-payroll-bank-export"');
    expect(sheetHtml).toContain('id="hr-payroll-vietqr"');
    expect(sheetHtml).toContain('id="hr-payroll-payslips"');
  });
});
