// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, mounted DOM interaction, a11y, and VI/EN i18n parity tests for Stage 28B S28B-2
// Unified /hr/my Self-Service Hub UI panel (#8930).
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrSelfHubAiStatusResult,
  HrSelfHubReadResult,
  HrSelfPayslipVarianceExplainInput,
  HrSelfPayslipVarianceExplainResult,
  HrSelfProfile,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  readHubCalls: [] as Array<{ taxYear?: number }>,
  readHubImpl: null as null | ((input: { taxYear?: number }) => Promise<HrSelfHubReadResult>),
  aiStatusImpl: null as null | (() => Promise<HrSelfHubAiStatusResult>),
  explainCalls: [] as HrSelfPayslipVarianceExplainInput[],
  explainImpl: null as
    | null
    | ((input: HrSelfPayslipVarianceExplainInput) => Promise<HrSelfPayslipVarianceExplainResult>),
}));

vi.mock('@ludy/ui/components/tabs', async () => {
  const { createContext, createElement: h, useContext } = await import('react');
  const TabsCtx = createContext<{ value: string; onValueChange?: ((next: string) => void) | undefined }>({
    value: '',
  });
  return {
    Tabs: ({
      value = '',
      onValueChange,
      children,
      ...rest
    }: {
      value?: string | undefined;
      onValueChange?: ((next: string) => void) | undefined;
      children?: ReactNode;
      [k: string]: unknown;
    }) =>
      h(
        TabsCtx.Provider,
        { value: { value, onValueChange } },
        h('div', { 'data-slot': 'tabs', ...rest }, children),
      ),
    TabsList: ({
      children,
      variant: _variant,
      activateOnFocus: _activateOnFocus,
      ...rest
    }: {
      children?: ReactNode;
      variant?: string;
      activateOnFocus?: boolean;
      [k: string]: unknown;
    }) => h('div', { role: 'tablist', 'data-slot': 'tabs-list', ...rest }, children),
    TabsTrigger: ({
      value,
      children,
      ...rest
    }: {
      value: string;
      children?: ReactNode;
      [k: string]: unknown;
    }) => {
      const ctx = useContext(TabsCtx);
      return h(
        'button',
        {
          type: 'button',
          role: 'tab',
          'aria-selected': ctx.value === value,
          'data-slot': 'tabs-trigger',
          onClick: () => ctx.onValueChange?.(value),
          ...rest,
        },
        children,
      );
    },
    TabsContent: ({
      value,
      children,
      ...rest
    }: {
      value: string;
      children?: ReactNode;
      [k: string]: unknown;
    }) => {
      const ctx = useContext(TabsCtx);
      return ctx.value === value
        ? h('div', { role: 'tabpanel', 'data-slot': 'tabs-content', ...rest }, children)
        : null;
    },
  };
});

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'demo-org' }),
  Link: ({ children, to, ...rest }: Record<string, unknown>) => (
    <a href={String(to ?? '')} {...rest}>
      {children as never}
    </a>
  ),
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
            if (joined === 'hr.self.hub.read') {
              const input = (opts?.input ?? {}) as { taxYear?: number };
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
            if (joined === 'hr.self.hub.aiStatus') {
              return {
                queryKey: [...path, opts?.input ?? {}],
                queryFn: async () => {
                  if (testState.aiStatusImpl) return testState.aiStatusImpl();
                  return { aiStopped: false, aiBudgetSpent: false };
                },
              };
            }
            return {
              queryKey: [...path, opts?.input ?? {}],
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
        self: {
          hub: {
            explainVariance: async (input: HrSelfPayslipVarianceExplainInput) => {
              testState.explainCalls.push(input);
              if (!testState.explainImpl) {
                throw new Error('explainImpl not configured');
              }
              return testState.explainImpl(input);
            },
          },
        },
      },
    },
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
  HrSelfServiceHubPanel,
  buildTaxYearOptions,
  formatSignedDelta,
  formatSignedPct,
} = await import('../src/components/hr/HrSelfServiceHubPanel.tsx');
const { clearArrivalHighlight, scrollAndHighlightTarget } = await import(
  '../src/components/hr/hr-scroll-arrival.ts'
);
const { HrSelfServicePage } = await import('../src/routes/hr-my.tsx');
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

const LINE_CURR = '00000000-0000-7000-8000-000000008931';
const LINE_PREV = '00000000-0000-7000-8000-000000008932';
const RUN_CURR = '00000000-0000-7000-8000-000000008933';
const RUN_PREV = '00000000-0000-7000-8000-000000008934';
const OB_ID = '00000000-0000-7000-8000-000000008935';

function sampleHubData(overrides: Partial<HrSelfHubReadResult> = {}): HrSelfHubReadResult {
  return {
    linked: true,
    taxYear: 2026,
    asOf: '2026-12-15',
    payslipVariance: {
      hasComparison: true,
      current: {
        lineId: LINE_CURR,
        runId: RUN_CURR,
        month: '2026-11',
        gross: '23000000.00',
        baseWage: '18000000.00',
        allowances: '1500000.00',
        overtimeAndNight: '2000000.00',
        bonusAndRetro: '1500000.00',
        employeeInsurance: '1890000.00',
        pit: '610000.00',
        deductions: '0.00',
        expenseReimbursement: '500000.00',
        net: '21000000.00',
      },
      previous: {
        lineId: LINE_PREV,
        runId: RUN_PREV,
        month: '2026-10',
        gross: '20000000.00',
        baseWage: '18000000.00',
        allowances: '1500000.00',
        overtimeAndNight: '500000.00',
        bonusAndRetro: '0.00',
        employeeInsurance: '1890000.00',
        pit: '410000.00',
        deductions: '200000.00',
        expenseReimbursement: '0.00',
        net: '17500000.00',
      },
      deltas: {
        gross: '3000000.00',
        baseWage: '0.00',
        allowances: '0.00',
        overtimeAndNight: '1500000.00',
        bonusAndRetro: '1500000.00',
        employeeInsurance: '0.00',
        pit: '200000.00',
        deductions: '-200000.00',
        expenseReimbursement: '500000.00',
        net: '3500000.00',
      },
      direction: 'up',
      netChangePct: '20.0',
      grossChangePct: '15.0',
      drivers: ['overtime_changed', 'bonus_retro_changed', 'pit_changed'],
      unconfirmedCount: 1,
      disputedCount: 0,
    },
    pitSummary: {
      taxYear: 2026,
      approvedMonthsCount: 11,
      grossYtd: '225000000.00',
      employeeInsuranceYtd: '20790000.00',
      taxableIncomeYtd: '204210000.00',
      pitWithheldYtd: '5200000.00',
      netYtd: '199010000.00',
      eligibilityStatus: 'eligible',
      authorizationStatus: 'pending_employee',
      singleIncomeAttested: false,
      continuous12m: true,
      certificate03Issued: true,
      certificate03Ref: '03TNCN-2026-0042',
      electronicCertificateNote:
        'Chứng từ khấu trừ thuế TNCN điện tử mẫu 03/TNCN (Nghị định 70/2025/NĐ-CP) do đơn vị chi trả phát hành trên hệ thống chứng từ thuế điện tử.',
      notSentNotice: 'Chưa nộp cơ quan thuế.',
    },
    onboardingProfile: {
      hasNationalId: true,
      hasTaxCode: true,
      hasInsuranceNumber: false,
      hasBankAccount: true,
      latestOnboarding: {
        id: OB_ID,
        status: 'pending',
        contactConfirmed: true,
        idConfirmed: true,
        bankConfirmed: true,
        handbookConfirmed: false,
        createdAt: '2026-01-10T03:00:00.000Z',
      },
      mandatoryDocuments: {
        totalRequired: 4,
        verifiedCount: 2,
        pendingCount: 1,
        expiredCount: 0,
        missingKinds: ['health_check'],
      },
      pendingProfileChangeCount: 1,
      latestProfileChangeStatus: 'pending',
      pendingLetterRequestCount: 0,
      latestLetterRequestStatus: null,
      pendingPolicyCount: 1,
    },
    readiness: {
      scorePct: 64,
      pendingActionCount: 5,
      actionItems: [
        {
          kind: 'unconfirmed_payslips',
          severity: 'medium',
          count: 1,
          targetTab: 'pay',
          targetAnchor: '#hr-my-payslips',
        },
        {
          kind: 'pit_authorization_pending',
          severity: 'high',
          count: 1,
          targetTab: 'pay',
          targetAnchor: '#hr-my-pit',
        },
        {
          kind: 'mandatory_documents_missing',
          severity: 'high',
          count: 1,
          targetTab: 'profile',
          targetAnchor: '#hr-my-documents',
        },
        {
          kind: 'pending_policies',
          severity: 'medium',
          count: 1,
          targetTab: 'profile',
          targetAnchor: '#hr-my-policies',
        },
        {
          kind: 'pending_profile_changes',
          severity: 'info',
          count: 1,
          targetTab: 'profile',
          targetAnchor: '#hr-my-profile-letters',
        },
      ],
    },
    ...overrides,
  };
}

function sampleExplain(
  overrides: Partial<HrSelfPayslipVarianceExplainResult> = {},
): HrSelfPayslipVarianceExplainResult {
  return {
    ai: 'used',
    tainted: true,
    linked: true,
    taxYear: 2026,
    hasComparison: true,
    currentMonth: '2026-11',
    previousMonth: '2026-10',
    direction: 'up',
    netChangePct: '20.0',
    grossChangePct: '15.0',
    drivers: ['overtime_changed', 'bonus_retro_changed'],
    summary: 'Thực lĩnh kỳ 2026-11 tăng 20.0% so với 2026-10 chủ yếu do tăng ca và thưởng.',
    highlights: ['Tăng ca & làm đêm tăng so với kỳ trước.', 'Thưởng / truy lĩnh tăng thêm.'],
    nextActions: ['Kiểm tra lại số giờ tăng ca và bấm xác nhận phiếu lương kỳ 2026-11.'],
    deterministicSummary:
      'Bản chuẩn xác: thực lĩnh kỳ 2026-11 tăng 20.0% so với 2026-10 do tăng ca và thưởng.',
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

describe('HR Stage 28B S28B-2 Self-Service Hub UI (#8930)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    setActiveLocale('vi');
    testState.queryClient.clear();
    testState.readHubCalls = [];
    testState.readHubImpl = null;
    testState.aiStatusImpl = null;
    testState.explainCalls = [];
    testState.explainImpl = null;
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    await domHarness.teardownScopedDom();
    testState.queryClient.clear();
  });

  it('formats signed VND deltas, percentages, and tax year options with decimal precision', () => {
    const fmt = (v: string, c: string) => formatMoney(v, 'vi', c);
    expect(formatSignedDelta('3500000.00', fmt)).toMatch(/^\+3\.500\.000/);
    expect(formatSignedDelta('-1200000.00', fmt)).toMatch(/^-1\.200\.000/);
    expect(formatSignedDelta('0.00', fmt)).toMatch(/^0/);
    expect(formatSignedPct('20.0', 'vi')).toBe('+20,0%');
    expect(formatSignedPct('20.0', 'en')).toBe('+20.0%');
    expect(formatSignedPct('-6.8', 'vi')).toBe('-6,8%');
    expect(formatSignedPct('-6.8', 'en')).toBe('-6.8%');
    expect(formatSignedPct('0.0', 'vi')).toBe('0,0%');
    expect(formatSignedPct('0.0', 'en')).toBe('0.0%');
    expect(formatSignedPct(null, 'vi')).toBeNull();
    expect(buildTaxYearOptions(2026)).toEqual([2026, 2025, 2024]);
  });

  it('renders all 4 Hub pillars with WCAG roles, 03/TNCN ref, presence-only badges, and zero em dashes', () => {
    const html = renderSsr(
      <HrSelfServiceHubPanel
        linked
        onJumpToSection={() => undefined}
        dataOverride={sampleHubData()}
        initialExplainOverride={sampleExplain()}
      />,
      'vi',
    );

    expect(html).toContain('data-testid="hr-self-service-hub-panel"');
    expect(html).toContain('data-testid="hr-self-hub-readiness"');
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-valuenow="64"');
    expect(html).toContain('aria-valuemin="0"');
    expect(html).toContain('aria-valuemax="100"');
    expect(html).toContain('data-testid="hr-self-hub-action-unconfirmed_payslips"');
    expect(html).toContain('data-testid="hr-self-hub-action-pit_authorization_pending"');
    expect(html).toContain('data-testid="hr-self-hub-action-mandatory_documents_missing"');
    expect(html).toContain('data-testid="hr-self-hub-variance"');
    expect(html).toContain('data-testid="hr-self-hub-variance-pct"');
    expect(html).toContain('+20,0%');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('data-testid="hr-self-hub-variance-toggle"');
    expect(html).toContain('data-testid="hr-self-hub-ly-explain"');
    expect(html).toContain('data-testid="hr-self-hub-privacy-badge"');
    expect(html).toContain('data-testid="hr-self-hub-ly-result"');
    expect(html).toContain('data-testid="hr-self-hub-pit"');
    expect(html).toContain('data-testid="hr-self-hub-tax-year"');
    expect(html).toContain('03TNCN-2026-0042');
    expect(html).toContain('text-right tabular-nums');
    expect(html).toContain('data-testid="hr-self-hub-profile"');
    expect(html).toContain('data-testid="hr-self-hub-presence-cccd"');
    expect(html).toContain('data-testid="hr-self-hub-presence-mst"');
    expect(html).toContain('data-testid="hr-self-hub-presence-bhxh"');
    expect(html).toContain('data-testid="hr-self-hub-presence-bank"');
    expect(html).toContain('min-h-11');
    expect(html).not.toMatch(/[\u2013\u2014]/);

    const enHtml = renderSsr(
      <HrSelfServiceHubPanel
        linked
        onJumpToSection={() => undefined}
        dataOverride={sampleHubData({
          payslipVariance: {
            ...sampleHubData().payslipVariance!,
            netChangePct: '6.8',
          },
        })}
      />,
      'en',
    );
    expect(enHtml).toContain('+6.8%');

    const zeroViHtml = renderSsr(
      <HrSelfServiceHubPanel
        linked
        onJumpToSection={() => undefined}
        dataOverride={sampleHubData({
          payslipVariance: {
            ...sampleHubData().payslipVariance!,
            direction: 'flat',
            netChangePct: '0.0',
          },
        })}
      />,
      'vi',
    );
    expect(zeroViHtml).toContain('0,0%');
  });

  it('renders negative MoM variance, first-month, no-payslips, pending 03/TNCN, AI-off fallback, and unlinked states', () => {
    const negativeData = sampleHubData({
      payslipVariance: {
        ...sampleHubData().payslipVariance!,
        direction: 'down',
        netChangePct: '-6.8',
        deltas: {
          ...sampleHubData().payslipVariance!.deltas!,
          net: '-1200000.00',
          gross: '-1000000.00',
        },
      },
      pitSummary: {
        ...sampleHubData().pitSummary!,
        certificate03Issued: false,
        certificate03Ref: null,
        authorizationStatus: null,
      },
      readiness: {
        scorePct: 100,
        pendingActionCount: 0,
        actionItems: [],
      },
    });

    const negativeHtml = renderSsr(
      <HrSelfServiceHubPanel
        linked
        onJumpToSection={() => undefined}
        dataOverride={negativeData}
        aiStatusOverride={{ aiStopped: true, aiBudgetSpent: false }}
        initialExplainOverride={sampleExplain({ ai: 'off' })}
      />,
      'vi',
    );
    expect(negativeHtml).toContain('-6,8%');
    expect(negativeHtml).toContain('data-testid="hr-self-hub-all-clear"');
    expect(negativeHtml).toContain('data-testid="hr-self-hub-ai-status-notice"');
    expect(negativeHtml).toContain('data-testid="hr-self-hub-ly-fallback-banner"');
    expect(negativeHtml).toContain('03/TNCN chưa phát hành');

    const negativeEnHtml = renderSsr(
      <HrSelfServiceHubPanel
        linked
        onJumpToSection={() => undefined}
        dataOverride={negativeData}
      />,
      'en',
    );
    expect(negativeEnHtml).toContain('-6.8%');

    const firstMonthHtml = renderSsr(
      <HrSelfServiceHubPanel
        linked
        onJumpToSection={() => undefined}
        dataOverride={sampleHubData({
          payslipVariance: {
            hasComparison: false,
            current: sampleHubData().payslipVariance!.current,
            previous: null,
            deltas: null,
            direction: null,
            netChangePct: null,
            grossChangePct: null,
            drivers: [],
            unconfirmedCount: 0,
            disputedCount: 0,
          },
        })}
      />,
      'en',
    );
    expect(firstMonthHtml).toContain('data-testid="hr-self-hub-variance-first-month"');
    expect(firstMonthHtml).toContain('2026-11');

    const noPayslipHtml = renderSsr(
      <HrSelfServiceHubPanel
        linked
        onJumpToSection={() => undefined}
        dataOverride={sampleHubData({
          payslipVariance: {
            hasComparison: false,
            current: null,
            previous: null,
            deltas: null,
            direction: null,
            netChangePct: null,
            grossChangePct: null,
            drivers: [],
            unconfirmedCount: 0,
            disputedCount: 0,
          },
        })}
      />,
      'en',
    );
    expect(noPayslipHtml).toContain('data-testid="hr-self-hub-variance-empty"');

    const unlinkedHtml = renderSsr(
      <HrSelfServiceHubPanel linked={false} onJumpToSection={() => undefined} />,
      'vi',
    );
    expect(unlinkedHtml).toContain('data-testid="hr-self-service-hub-unlinked"');
    expect(unlinkedHtml).not.toContain('data-testid="hr-self-hub-readiness"');
  });

  it('mounts inside HrSelfServicePage overview tab and exposes all target section anchors on pay and profile tabs', () => {
    const profile: HrSelfProfile = {
      linked: true,
      employeeId: '00000000-0000-7000-8000-000000008940',
      displayName: 'Nguyễn Thị Lan',
      legalEntityId: '00000000-0000-7000-8000-000000008941',
      legalEntityName: 'Công ty TNHH Mẫu',
      departmentId: null,
      departmentName: 'Vận hành',
      departmentManagerName: null,
      jobTitle: 'Chuyên viên',
      status: 'active',
      hireDate: '2025-02-01',
      endedOn: null,
      managesDepartmentCount: 0,
      managedDepartments: [],
    };
    testState.queryClient.setQueryData(['hr', 'self', 'profile', 'get', {}], profile);

    const overviewHtml = renderSsr(<HrSelfServicePage initialTab="overview" />, 'vi');
    expect(overviewHtml).toContain('data-testid="hr-self-service-hub-panel"');
    expect(overviewHtml).toContain('data-testid="hr-my-stat-strip"');

    const payHtml = renderSsr(<HrSelfServicePage initialTab="pay" />, 'vi');
    expect(payHtml).toContain('id="hr-my-payslips"');
    expect(payHtml).toContain('id="hr-my-pit"');
    expect(payHtml).toContain('tabindex="-1"');

    const profileHtml = renderSsr(<HrSelfServicePage initialTab="profile" />, 'vi');
    expect(profileHtml).toContain('id="hr-my-onboarding"');
    expect(profileHtml).toContain('id="hr-my-profile-letters"');
    expect(profileHtml).toContain('id="hr-my-documents"');
    expect(profileHtml).toContain('id="hr-my-policies"');
    expect(profileHtml).toContain('tabindex="-1"');
  });

  it('handles 1-click jump callbacks, breakdown toggle, Ly live/fallback/error states, and tax-year switching in mounted DOM', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-06-15T00:00:00Z'));

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    const jumps: Array<{ tab: 'pay' | 'profile'; anchor: string }> = [];
    testState.readHubImpl = async (input) => {
      const year = input.taxYear ?? 2026;
      return sampleHubData({
        taxYear: year,
        pitSummary: {
          ...sampleHubData().pitSummary!,
          taxYear: year,
          approvedMonthsCount: year === 2025 ? 12 : 11,
          certificate03Ref: year === 2025 ? '03TNCN-2025-0099' : '03TNCN-2026-0042',
        },
      });
    };
    testState.aiStatusImpl = async () => ({ aiStopped: false, aiBudgetSpent: false });
    testState.explainImpl = async () => sampleExplain({ ai: 'used' });

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrSelfServiceHubPanel
              linked
              onJumpToSection={(tab, anchor) => jumps.push({ tab, anchor })}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(
      () => container.querySelector('[data-testid="hr-self-hub-readiness"]') !== null,
      'hub data loaded',
    );

    // 1. 1-click readiness and pillar jump callbacks
    const unconfirmedBtn = container.querySelector(
      '[data-testid="hr-self-hub-action-unconfirmed_payslips"]',
    )!;
    const docsActionBtn = container.querySelector(
      '[data-testid="hr-self-hub-action-mandatory_documents_missing"]',
    )!;
    const pitJumpBtn = container.querySelector('[data-testid="hr-self-hub-jump-pit"]')!;
    const profileLettersJumpBtn = container.querySelector(
      '[data-testid="hr-self-hub-jump-profile-letters"]',
    )!;

    await act(async () => {
      clickNode(unconfirmedBtn);
      clickNode(docsActionBtn);
      clickNode(pitJumpBtn);
      clickNode(profileLettersJumpBtn);
    });

    expect(jumps).toEqual([
      { tab: 'pay', anchor: '#hr-my-payslips' },
      { tab: 'profile', anchor: '#hr-my-documents' },
      { tab: 'pay', anchor: '#hr-my-pit' },
      { tab: 'profile', anchor: '#hr-my-profile-letters' },
    ]);

    // 2. Expandable MoM breakdown toggle
    const toggleBtn = container.querySelector('[data-testid="hr-self-hub-variance-toggle"]')!;
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-testid="hr-self-hub-variance-breakdown"]')).toBeNull();

    await act(async () => {
      clickNode(toggleBtn);
    });
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');
    expect(
      container.querySelector('[data-testid="hr-self-hub-variance-row-baseWage"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="hr-self-hub-variance-row-overtimeAndNight"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-testid="hr-self-hub-variance-row-net"]')).not.toBeNull();

    await act(async () => {
      clickNode(toggleBtn);
    });
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');

    // 3. Ly live explanation
    const lyBtn = container.querySelector('[data-testid="hr-self-hub-ly-explain"]')!;
    await act(async () => {
      clickNode(lyBtn);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-self-hub-ly-result"]') !== null,
      'ly live explanation rendered',
    );
    expect(testState.explainCalls).toHaveLength(1);
    expect(testState.explainCalls[0]).toMatchObject({ taxYear: 2026, lang: 'vi', withAi: true });
    expect(container.querySelector('[data-testid="hr-self-hub-ly-fallback-banner"]')).toBeNull();

    // 4. Ly AI-off deterministic fallback
    testState.explainImpl = async () => sampleExplain({ ai: 'off' });
    await act(async () => {
      clickNode(lyBtn);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-self-hub-ly-fallback-banner"]') !== null,
      'ly AI-off fallback rendered',
    );

    // 5. Ly mutation error handling
    testState.explainImpl = async () => {
      throw new Error('Không thể kết nối máy chủ');
    };
    await act(async () => {
      clickNode(lyBtn);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-self-hub-ly-error"]') !== null,
      'ly error rendered',
    );
    expect(container.querySelector('[data-testid="hr-self-hub-ly-error"]')!.textContent).toContain(
      'Không thể kết nối máy chủ',
    );

    // 6. Tax-year selector triggers reload for 2025
    const taxYearSelect = container.querySelector('[data-testid="hr-self-hub-tax-year"]')!;
    await act(async () => {
      setSelectValue(taxYearSelect, '2025');
    });
    await waitUntil(
      () => container.textContent.includes('03TNCN-2025-0099'),
      '2025 PIT summary reloaded',
    );
    expect(testState.readHubCalls.some((c) => c.taxYear === 2025)).toBe(true);
  });

  it('keeps tax-year selector mounted across loading/error, syncs loaded data.taxYear without clobbering switches, and guards stale explanations', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-06-15T00:00:00Z'));

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    let resolveInitial2026!: (value: HrSelfHubReadResult) => void;
    let reject2024!: (err: Error) => void;
    testState.readHubImpl = (input) => {
      if (input.taxYear === 2026) {
        return new Promise<HrSelfHubReadResult>((resolve) => {
          resolveInitial2026 = resolve;
        });
      }
      if (input.taxYear === 2024) {
        return new Promise<HrSelfHubReadResult>((_resolve, reject) => {
          reject2024 = reject;
        });
      }
      return Promise.resolve(
        sampleHubData({
          taxYear: 2025,
          pitSummary: {
            ...sampleHubData().pitSummary!,
            taxYear: 2025,
            certificate03Ref: '03TNCN-2025-0099',
          },
        }),
      );
    };
    testState.aiStatusImpl = async () => ({ aiStopped: false, aiBudgetSpent: false });

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrSelfServiceHubPanel linked onJumpToSection={() => undefined} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    // Tax-year selector stays mounted during loading skeleton
    expect(container.querySelector('[data-testid="hr-self-hub-skeleton"]')).not.toBeNull();
    const initialSelect = container.querySelector('[data-testid="hr-self-hub-tax-year"]') as FakeDomNode;
    expect(initialSelect).not.toBeNull();
    expect(initialSelect.value).toBe('2026');

    // Server defaults 2026 -> 2025: selector syncs to 2025
    await act(async () => {
      resolveInitial2026(
        sampleHubData({
          taxYear: 2025,
          pitSummary: {
            ...sampleHubData().pitSummary!,
            taxYear: 2025,
            certificate03Ref: '03TNCN-2025-0099',
          },
        }),
      );
    });
    await waitUntil(
      () =>
        container.textContent.includes('03TNCN-2025-0099') &&
        (container.querySelector('[data-testid="hr-self-hub-tax-year"]') as FakeDomNode).value ===
          '2025',
      'selector synced to loaded data.taxYear 2025',
    );
    expect(container.querySelector('[data-testid="hr-self-hub-tax-year"]')).toBe(initialSelect);

    // Switch to 2024 while focused: selector remains mounted, preserves focus, and holds 2024 across loading/error
    initialSelect.focus();
    expect(document.activeElement).toBe(initialSelect);
    await act(async () => {
      setSelectValue(initialSelect, '2024');
    });
    expect(container.querySelector('[data-testid="hr-self-hub-skeleton"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="hr-self-hub-tax-year"]')).toBe(initialSelect);
    expect(initialSelect.value).toBe('2024');
    expect(document.activeElement).toBe(initialSelect);

    await act(async () => {
      reject2024(new Error('Không thể tải dữ liệu 2024'));
    });
    await waitUntil(
      () => container.textContent.includes('Không thể tải dữ liệu 2024'),
      '2024 error rendered',
    );
    expect(container.querySelector('[data-testid="hr-self-hub-tax-year"]')).toBe(initialSelect);
    expect(document.activeElement).toBe(initialSelect);
    expect(initialSelect.value).toBe('2024');

    // Recover from error state by switching tax year to 2026 while preserving focus
    testState.readHubImpl = async (input) =>
      sampleHubData({
        taxYear: input.taxYear ?? 2026,
        pitSummary: {
          ...sampleHubData().pitSummary!,
          taxYear: input.taxYear ?? 2026,
          certificate03Ref: `03TNCN-${input.taxYear ?? 2026}-0042`,
        },
      });
    await act(async () => {
      setSelectValue(initialSelect, '2026');
    });
    await waitUntil(
      () => container.textContent.includes('03TNCN-2026-0042'),
      'recovered to 2026 from error state',
    );
    expect(document.activeElement).toBe(initialSelect);

    // Stale explanation response guard: reject mismatched months and mismatched taxYear
    let resolveExplain!: (value: HrSelfPayslipVarianceExplainResult) => void;
    testState.explainImpl = () =>
      new Promise<HrSelfPayslipVarianceExplainResult>((resolve) => {
        resolveExplain = resolve;
      });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-self-hub-ly-explain"]')!);
    });
    await act(async () => {
      resolveExplain(
        sampleExplain({
          taxYear: 2026,
          currentMonth: '2026-10',
          previousMonth: '2026-09',
        }),
      );
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    });
    expect(container.querySelector('[data-testid="hr-self-hub-ly-result"]')).toBeNull();
    expect(container.querySelector('[data-testid="hr-self-hub-ly-stale-notice"]')).not.toBeNull();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-self-hub-ly-explain"]')!);
    });
    await act(async () => {
      resolveExplain(sampleExplain({ taxYear: 2025 }));
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    });
    expect(container.querySelector('[data-testid="hr-self-hub-ly-result"]')).toBeNull();
    expect(container.querySelector('[data-testid="hr-self-hub-ly-stale-notice"]')).not.toBeNull();

    testState.explainImpl = async () => sampleExplain({ taxYear: 2026 });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-self-hub-ly-explain"]')!);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-self-hub-ly-result"]') !== null,
      'matching explanation stored',
    );
    expect(container.querySelector('[data-testid="hr-self-hub-ly-stale-notice"]')).toBeNull();

    // dataOverride taxYear syncs selector even when pinned clock is 2026
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrSelfServiceHubPanel
              linked
              onJumpToSection={() => undefined}
              dataOverride={sampleHubData({ taxYear: 2024 })}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    const overrideSelect = container.querySelector(
      '[data-testid="hr-self-hub-tax-year"]',
    ) as FakeDomNode;
    expect(overrideSelect.options.find((o) => o.selected)?.value).toBe('2024');

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrSelfServiceHubPanel
              key="override-fresh"
              linked
              onJumpToSection={() => undefined}
              dataOverride={sampleHubData({ taxYear: 2024 })}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    expect(
      (container.querySelector('[data-testid="hr-self-hub-tax-year"]') as FakeDomNode).value,
    ).toBe('2024');
  });

  it('respects prefers-reduced-motion in scrollAndHighlightTarget and waits for TabsContent mount before moving focus on section jump', async () => {
    const body = domHarness.installScopedDom();
    vi.stubGlobal('location', {
      search: '',
      hash: '',
      pathname: '/demo-org/hr/my',
      origin: 'http://localhost',
      href: 'http://localhost/demo-org/hr/my',
    });

    // 1. Direct reduced-motion vs smooth behavior check on scrollAndHighlightTarget
    const unitNode = new FakeDomNode(1, 'section');
    const unitScrollSpy = vi.fn();
    const unitFocusSpy = vi.fn();
    (
      unitNode as unknown as {
        scrollIntoView: (opts?: unknown) => void;
        focus: (opts?: unknown) => void;
      }
    ).scrollIntoView = unitScrollSpy;
    (unitNode as unknown as { focus: (opts?: unknown) => void }).focus = unitFocusSpy;

    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    scrollAndHighlightTarget(unitNode as unknown as HTMLElement, { focus: true });
    expect(unitScrollSpy).toHaveBeenLastCalledWith({ behavior: 'auto', block: 'nearest' });
    expect(unitFocusSpy).toHaveBeenLastCalledWith({ preventScroll: true });
    clearArrivalHighlight(unitNode as unknown as HTMLElement);

    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    scrollAndHighlightTarget(unitNode as unknown as HTMLElement, { focus: true });
    expect(unitScrollSpy).toHaveBeenLastCalledWith({ behavior: 'smooth', block: 'nearest' });
    clearArrivalHighlight(unitNode as unknown as HTMLElement);

    // 2. Mounted HrSelfServicePage jump waits for target TabsContent mount, scrolls with reduced motion, and focuses target
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));

    const profile: HrSelfProfile = {
      linked: true,
      employeeId: '00000000-0000-7000-8000-000000008940',
      displayName: 'Nguyễn Thị Lan',
      legalEntityId: '00000000-0000-7000-8000-000000008941',
      legalEntityName: 'Công ty TNHH Mẫu',
      departmentId: null,
      departmentName: 'Vận hành',
      departmentManagerName: null,
      jobTitle: 'Chuyên viên',
      status: 'active',
      hireDate: '2025-02-01',
      endedOn: null,
      managesDepartmentCount: 0,
      managedDepartments: [],
    };
    testState.queryClient.setQueryData(['hr', 'self', 'profile', 'get', {}], profile);
    testState.readHubImpl = async () => sampleHubData();
    testState.aiStatusImpl = async () => ({ aiStopped: false, aiBudgetSpent: false });

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const pageScrollSpy = vi.fn();
    Object.defineProperty(FakeDomNode.prototype, 'scrollIntoView', {
      value: pageScrollSpy,
      configurable: true,
    });

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.queryClient}>
            <I18nProvider>
              <HrSelfServicePage initialTab="overview" />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

      await waitUntil(
        () => container.querySelector('[data-testid="hr-self-hub-jump-pit"]') !== null,
        'hub jump button mounted in overview',
      );
      expect(document.getElementById('hr-my-pit')).toBeNull();

      await act(async () => {
        clickNode(container.querySelector('[data-testid="hr-self-hub-jump-pit"]')!);
      });

      await waitUntil(
        () => (document.activeElement as FakeDomNode | null)?.id === 'hr-my-pit',
        'focus moved to #hr-my-pit after pay TabsContent mounted',
      );

      const pitTarget = document.getElementById('hr-my-pit') as unknown as FakeDomNode;
      expect(pitTarget).not.toBeNull();
      expect(pitTarget.tabIndex).toBe(-1);
      expect(document.activeElement).toBe(pitTarget);
      expect(pitTarget.getAttribute('data-arrival-highlight')).toBe('true');
      expect(pageScrollSpy).toHaveBeenCalledWith({ behavior: 'auto', block: 'nearest' });
      clearArrivalHighlight(pitTarget as unknown as HTMLElement);
    } finally {
      delete (FakeDomNode.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  it('maintains full VI/EN i18n parity with zero em/en dashes, zero assistant wording, and placeholder coworker names', () => {
    expect(collectLeafKeys(viMessages.hrMy.hub)).toEqual(collectLeafKeys(enMessages.hrMy.hub));
    expect(enMessages.hrMy.hub.variance.lyExplainBtn).toBe('Explain payslip variance');
    expect(viMessages.hrMy.hub.variance.lyExplainBtn).toBe('Giải thích biến động phiếu lương');
    expect(enMessages.hrMy.hub.variance.lyExplainBtn).not.toMatch(/\bAsk\b|\{finance\}/i);
    expect(viMessages.hrMy.hub.variance.lyExplainBtn).not.toMatch(/\b(Hỏi|Nhờ)\b|\{finance\}/i);
    expect(enMessages.hrMy.hub.variance.lyResultHeading).toContain('{finance}');
    expect(viMessages.hrMy.hub.variance.lyResultHeading).toContain('{finance}');
    expect(enMessages.hrMy.hub.variance.lyDisclaimer).toContain('{finance}');
    expect(viMessages.hrMy.hub.variance.lyDisclaimer).toContain('{finance}');

    const values = [
      ...collectLeafValues(viMessages.hrMy.hub),
      ...collectLeafValues(enMessages.hrMy.hub),
    ];
    for (const s of values) {
      expect(s).not.toMatch(/[\u2013\u2014<>]/);
      expect(s.normalize('NFC')).not.toMatch(/assistant|trợ lý/i);
      expect(s).not.toMatch(/(?<![\p{L}\p{N}_])(Vy|Ly)(?![\p{L}\p{N}_])/u);
    }
  });
});
