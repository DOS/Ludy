// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for MFA step-up cancel/unmount races (#12534):
// Cancelling or unmounting StepUpPrompt while verifySecondFactor is pending must suppress onVerified
// and never trigger payroll approval or auto-publish in HrGuidedPayrollWizard.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, createElement, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HrPayrollGuidedStateResult } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const stepUpState = vi.hoisted(() => ({
  listFactors: vi.fn(),
  verifySecondFactor: vi.fn(),
}));

const cache = vi.hoisted(() => ({
  current: null as unknown as QueryClient,
}));

const apiMocks = vi.hoisted(() => ({
  runsOpen: vi.fn(),
  runsApprove: vi.fn(),
  linesSetInputs: vi.fn(),
  guidedSyncAll: vi.fn(),
  guidedPublishPayslips: vi.fn(),
  guidedBrief: vi.fn(),
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children?: ReactNode; to?: string; [k: string]: unknown }) =>
    createElement('a', { href: typeof to === 'string' ? to : '#', ...rest }, children),
  useParams: () => ({ slug: 'demo-org' }),
  useRouter: () => ({ navigate: vi.fn() }),
}));

vi.mock('@ludy/ui/components/checkbox', async () => {
  const { createElement: h } = await import('react');
  return {
    Checkbox: ({
      id,
      checked,
      disabled,
      onCheckedChange,
      ...rest
    }: {
      id?: string;
      checked?: boolean;
      disabled?: boolean;
      onCheckedChange?: (checked: boolean) => void;
      [k: string]: unknown;
    }) =>
      h('button', {
        type: 'button',
        role: 'checkbox',
        id,
        'aria-checked': Boolean(checked),
        disabled,
        onClick: () => {
          if (!disabled) onCheckedChange?.(!checked);
        },
        ...rest,
      }),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC({ defaultOptions: { queries: { retry: false } } });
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
        payroll: {
          runs: {
            open: apiMocks.runsOpen,
            approve: apiMocks.runsApprove,
          },
          lines: {
            setInputs: apiMocks.linesSetInputs,
          },
          guided: {
            syncAll: apiMocks.guidedSyncAll,
            publishPayslips: apiMocks.guidedPublishPayslips,
            brief: apiMocks.guidedBrief,
          },
        },
      },
    },
    clientForOrg: () => ({}),
    apiFetch: vi.fn(),
    queryClient: cache.current,
    getCurrentOrg: () => 'demo-org',
    errorMessage: (e: unknown) =>
      e && typeof e === 'object' && 'message' in e ? String((e as { message: unknown }).message) : String(e),
    isStepUpRequired: (e: unknown) =>
      Boolean(e && typeof e === 'object' && (e as { code?: unknown }).code === 'STEP_UP_REQUIRED'),
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  accessToken: () => Promise.resolve(null),
  auth: () => ({ mfa: { listFactors: stepUpState.listFactors } }),
  authErrorText: (e: unknown) => String(e),
  authFailure: (e: unknown) => e,
  getConfig: () => ({ modules: ['hr', 'finance'] }),
  oauthSignInConfig: () => null,
  redirectOauthMfa: () => Promise.reject(new Error('not called')),
  verifySecondFactor: stepUpState.verifySecondFactor,
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { StepUpPrompt } = await import('../src/components/two-factor.tsx');
const { HrGuidedPayrollWizard } = await import('../src/components/hr/HrGuidedPayrollWizard.tsx');
const { I18nProvider, OrgCurrencyProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const FACTOR = { id: 'f1', factor_type: 'totp', status: 'verified' };
const LE_ID = '00000000-0000-7000-8000-000000004201';
const RUN_VN = '00000000-0000-7000-8000-000000004211';
const FINGERPRINT = 'a'.repeat(64);

function makeGuidedStep3State(): HrPayrollGuidedStateResult {
  return {
    legalEntityId: LE_ID,
    employerName: 'Cong ty TNHH Minh Phat',
    month: '2026-12',
    recommendedStep: 3,
    inputs: {
      run: {
        runId: RUN_VN,
        status: 'draft',
        month: '2026-12',
        currency: 'VND',
        localizationPack: 'vn',
        fingerprint: FINGERPRINT,
        workingDays: '22',
        approvable: true,
        obstacles: [],
        approvedAt: null,
        headcount: 2,
      },
      sources: {
        timesheetStatus: 'locked',
        leaveApproved: 0,
        leavePending: 0,
        overtimeApproved: 0,
        overtimePending: 0,
        stage6bPendingSync: 0,
        stage8cAllowances: 0,
        attendancePayReady: true,
        unsyncedCommissions: 0,
        globalDeductionRulesCount: 0,
        scheduledPayChangesDue: 0,
      },
      onboardingBlockers: [],
      onboardingBlockersTotal: 0,
      onboardingBlockersTruncated: false,
    },
    variance: {
      hasRun: true,
      baselineRunId: null,
      baselineMonth: null,
      totals: {
        gross: { current: '55000000', baseline: '0', deltaAmount: '55000000', deltaPercent: null },
        net: { current: '46200000', baseline: '0', deltaAmount: '46200000', deltaPercent: null },
        employerCost: { current: '66825000', baseline: '0', deltaAmount: '66825000', deltaPercent: null },
        employeeInsurance: { current: '5775000', baseline: '0', deltaAmount: '5775000', deltaPercent: null },
        pit: { current: '3025000', baseline: '0', deltaAmount: '3025000', deltaPercent: null },
      },
      headcount: {
        current: 2,
        baseline: 0,
        joiners: 0,
        leavers: 0,
        unchanged: 2,
        flaggedCount: 0,
      },
      rows: [],
      totalRowCount: 0,
      truncated: false,
      checks: [],
    },
    finalize: {
      canApprove: true,
      requiresFlagAck: false,
      flaggedCount: 0,
      staleCount: 0,
      refusedCount: 0,
      blockingRulesCount: 0,
      payslips: {
        receipts: { eligibleCount: 2, publishedCount: 0, viewedCount: 0, confirmedCount: 0, disputedCount: 0 },
        email: { totalEligible: 2, readyToSend: 1, queued: 0, sent: 0, failed: 0, skippedNoEmail: 1 },
        chat: { enabledChannelsCount: 0, eligibleCount: 2, optedInCount: 0, notifiedCount: 0 },
      },
      payout: {
        showVietQr: true,
        payableCount: 2,
        bankReadyCount: 2,
        missingBankCount: 0,
        financeInstalled: true,
        glPosted: false,
      },
    },
  };
}

describe('StepUpPrompt and HrGuidedPayrollWizard MFA cancel/unmount race (#12534)', () => {
  const dom = createScopedDomHarness();

  beforeEach(() => {
    stepUpState.listFactors.mockReset();
    stepUpState.verifySecondFactor.mockReset();
    apiMocks.runsOpen.mockReset();
    apiMocks.runsApprove.mockReset();
    apiMocks.linesSetInputs.mockReset();
    apiMocks.guidedSyncAll.mockReset();
    apiMocks.guidedPublishPayslips.mockReset();
    apiMocks.guidedBrief.mockReset();
    cache.current.clear();
    dom.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
  });

  afterEach(async () => {
    await dom.teardownScopedDom();
  });

  it('suppresses onVerified when Cancel is clicked while verifySecondFactor is pending', async () => {
    let resolveVerify: ((value: { error: null }) => void) | null = null;
    stepUpState.listFactors.mockResolvedValue({ data: { totp: [FACTOR], all: [FACTOR] }, error: null });
    stepUpState.verifySecondFactor.mockImplementation(
      () =>
        new Promise<{ error: null }>((resolve) => {
          resolveVerify = resolve;
        }),
    );

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['auth', 'factors'], { totp: [FACTOR], all: [FACTOR] });
    const onVerified = vi.fn();
    const onCancel = vi.fn();

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    dom.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <IntlProvider locale="en" messages={catalog('en')}>
            <StepUpPrompt action="approve payroll" onVerified={onVerified} onCancel={onCancel} />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const rootNode = container as unknown as FakeDomNode;
    const form = rootNode.querySelector('form') as FakeDomNode | null;
    expect(form).not.toBeNull();

    // Start MFA verification; server response stays pending.
    await act(async () => {
      form!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(resolveVerify).not.toBeNull();

    // Click Cancel while verification is in flight (even without unmounting StepUpPrompt).
    const cancelBtn = rootNode.querySelectorAll('button').find((b) => b.getAttribute('type') === 'button') ?? null;
    expect(cancelBtn).not.toBeNull();
    await act(async () => {
      cancelBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(onCancel).toHaveBeenCalledTimes(1);

    // Late server resolution must NOT invoke onVerified.
    await act(async () => {
      resolveVerify?.({ error: null });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onVerified).not.toHaveBeenCalled();
  });

  it('suppresses onVerified when StepUpPrompt unmounts while verifySecondFactor is pending', async () => {
    let resolveVerify: ((value: { error: null }) => void) | null = null;
    stepUpState.listFactors.mockResolvedValue({ data: { totp: [FACTOR], all: [FACTOR] }, error: null });
    stepUpState.verifySecondFactor.mockImplementation(
      () =>
        new Promise<{ error: null }>((resolve) => {
          resolveVerify = resolve;
        }),
    );

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['auth', 'factors'], { totp: [FACTOR], all: [FACTOR] });
    const onVerified = vi.fn();

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <IntlProvider locale="en" messages={catalog('en')}>
            <StepUpPrompt action="approve payroll" onVerified={onVerified} />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const rootNode = container as unknown as FakeDomNode;
    const form = rootNode.querySelector('form') as FakeDomNode | null;
    expect(form).not.toBeNull();

    await act(async () => {
      form!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(resolveVerify).not.toBeNull();

    // Unmount StepUpPrompt while verification is in flight.
    await act(async () => {
      root.unmount();
    });

    await act(async () => {
      resolveVerify?.({ error: null });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onVerified).not.toHaveBeenCalled();
  });

  it('invokes onVerified normally under React StrictMode when not cancelled or unmounted', async () => {
    stepUpState.listFactors.mockResolvedValue({ data: { totp: [FACTOR], all: [FACTOR] }, error: null });
    stepUpState.verifySecondFactor.mockResolvedValue({ error: null });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['auth', 'factors'], { totp: [FACTOR], all: [FACTOR] });
    const onVerified = vi.fn();

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    dom.setMountedRoot(root);

    await act(async () => {
      root.render(
        <StrictMode>
          <QueryClientProvider client={qc}>
            <IntlProvider locale="en" messages={catalog('en')}>
              <StepUpPrompt action="approve payroll" onVerified={onVerified} onCancel={() => undefined} />
            </IntlProvider>
          </QueryClientProvider>
        </StrictMode>,
      );
    });

    const rootNode = container as unknown as FakeDomNode;
    const form = rootNode.querySelector('form') as FakeDomNode | null;
    expect(form).not.toBeNull();

    await act(async () => {
      form!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onVerified).toHaveBeenCalledTimes(1);
  });

  it('never triggers payroll approval or auto-publish in HrGuidedPayrollWizard when MFA step-up is cancelled in flight', async () => {
    let resolveVerify: ((value: { error: null }) => void) | null = null;
    stepUpState.listFactors.mockResolvedValue({ data: { totp: [FACTOR], all: [FACTOR] }, error: null });
    stepUpState.verifySecondFactor.mockImplementation(
      () =>
        new Promise<{ error: null }>((resolve) => {
          resolveVerify = resolve;
        }),
    );
    apiMocks.runsApprove.mockRejectedValueOnce({ code: 'STEP_UP_REQUIRED', message: 'Fresh MFA required' });
    cache.current.setQueryData(['auth', 'factors'], { totp: [FACTOR], all: [FACTOR] });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    dom.setMountedRoot(root);

    setActiveLocale('en');
    await act(async () => {
      root.render(
        <QueryClientProvider client={cache.current}>
          <I18nProvider>
            <OrgCurrencyProvider currency="VND">
              <HrGuidedPayrollWizard orgSlug="demo-org" initialStep={3} stateOverride={makeGuidedStep3State()} />
            </OrgCurrencyProvider>
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    const rootNode = container as unknown as FakeDomNode;
    const approveBtn = rootNode.querySelector('[data-testid="hr-guided-approve-btn"]');
    expect(approveBtn).not.toBeNull();

    // First click hits STEP_UP_REQUIRED and opens the real StepUpPrompt.
    await act(async () => {
      approveBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(apiMocks.runsApprove).toHaveBeenCalledTimes(1);

    const stepUpBox = rootNode.querySelector('[data-testid="hr-guided-step-up"]') as FakeDomNode | null;
    expect(stepUpBox).not.toBeNull();

    const form = stepUpBox!.querySelector('form') as FakeDomNode | null;
    expect(form).not.toBeNull();

    // Submit the MFA form while verifySecondFactor stays pending.
    await act(async () => {
      form!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(resolveVerify).not.toBeNull();

    // Click Cancel on StepUpPrompt before verification resolves.
    const cancelBtn = stepUpBox!.querySelectorAll('button').find((b) => b.getAttribute('type') === 'button') ?? null;
    expect(cancelBtn).not.toBeNull();
    await act(async () => {
      cancelBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(rootNode.querySelector('[data-testid="hr-guided-step-up"]')).toBeNull();

    // Resolve the late verification: approval must NOT be re-triggered and publish must NOT run.
    await act(async () => {
      resolveVerify?.({ error: null });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(apiMocks.runsApprove).toHaveBeenCalledTimes(1);
    expect(apiMocks.guidedPublishPayslips).not.toHaveBeenCalled();
  });
});
