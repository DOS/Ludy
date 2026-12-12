// SPDX-License-Identifier: AGPL-3.0-only
// SSR UI, mutation-driver, and VI/EN i18n parity tests for HR Stage 21 S21-2 (#8268):
// Pre-Exit Readiness blockers, Zalo OA / Telegram clearance reminder, and draft payroll settlement sync.
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HrOffboardingChecklistView } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));
const clearanceRemindMock = vi.hoisted(() => vi.fn());
const syncFinalSettlementMock = vi.hoisted(() => vi.fn());
const hookDriver = vi.hoisted(() => ({
  inTargetComponent: false,
  states: [] as unknown[],
  stateCursor: 0,
  mutations: [] as Array<{ isPending: boolean; error: unknown; variables: unknown; inFlight: Promise<void> | null }>,
  mutationCursor: 0,
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState: (<S,>(initialState?: S | (() => S)) => {
      if (!hookDriver.inTargetComponent) return actual.useState(initialState as S);
      const idx = hookDriver.stateCursor++;
      if (idx >= hookDriver.states.length) {
        hookDriver.states.push(typeof initialState === 'function' ? (initialState as () => S)() : initialState);
      }
      const setState = (action: S | ((prev: S) => S)) => {
        const prev = hookDriver.states[idx] as S;
        hookDriver.states[idx] = typeof action === 'function' ? (action as (p: S) => S)(prev) : action;
      };
      return [hookDriver.states[idx] as S, setState];
    }) as typeof actual.useState,
  };
});

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>();
  return {
    ...actual,
    useMutation: ((options: {
      onMutate?: (variables: unknown) => Promise<unknown> | unknown;
      mutationFn?: (variables: unknown) => Promise<unknown>;
      onSuccess?: (data: unknown, variables: unknown) => Promise<unknown> | unknown;
    }) => {
      if (!hookDriver.inTargetComponent) {
        return actual.useMutation(options as Parameters<typeof actual.useMutation>[0]);
      }
      const idx = hookDriver.mutationCursor++;
      if (idx >= hookDriver.mutations.length) {
        hookDriver.mutations.push({ isPending: false, error: null, variables: undefined, inFlight: null });
      }
      const slot = hookDriver.mutations[idx]!;
      return {
        isPending: slot.isPending,
        error: slot.error,
        variables: slot.variables,
        reset: () => {
          slot.isPending = false;
          slot.error = null;
          slot.variables = undefined;
        },
        mutate: (variables?: unknown) => {
          slot.isPending = true;
          slot.error = null;
          slot.variables = variables;
          slot.inFlight = (async () => {
            try {
              await options.onMutate?.(variables);
              const data = await options.mutationFn?.(variables);
              await options.onSuccess?.(data, variables);
              slot.isPending = false;
            } catch (err) {
              slot.error = err;
              slot.isPending = false;
            }
          })();
        },
      };
    }) as typeof actual.useMutation,
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['hr'] }),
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
        offboarding: {
          bootstrap: vi.fn(),
          addTask: vi.fn(),
          updateTask: vi.fn(),
          revokeAccess: vi.fn(),
          completeTermination: vi.fn(),
          pdf: vi.fn(),
          clearanceRemind: clearanceRemindMock,
          syncFinalSettlement: syncFinalSettlementMock,
        },
        assets: {
          clearanceSummary: vi.fn(),
        },
        payroll: {
          leave: {
            carryover: {
              settleOffboarding: vi.fn(),
            },
          },
        },
      },
    },
    queryClient: cache.current,
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
  };
});

const { HrOffboardingPanel } = await import('../src/components/hr-stage8d-panels.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const EMP_ID = '00000000-0000-7000-8000-000000002101';
const RUN_ID = '00000000-0000-7000-8000-000000002199';
const LINE_ID = '00000000-0000-7000-8000-000000002188';

function sampleChecklist(over: Partial<HrOffboardingChecklistView> = {}): HrOffboardingChecklistView {
  return {
    employeeId: EMP_ID,
    legalEntityId: '00000000-0000-7000-8000-000000000001',
    displayName: 'Nguyễn Văn Bình',
    jobTitle: 'Kỹ sư Phần mềm',
    departmentName: 'Kỹ thuật',
    employeeStatus: 'active',
    endedOn: null,
    linkedUserId: '00000000-0000-7000-8000-000000002102',
    linkedMemberName: 'Nguyễn Văn Bình',
    unreturnedAssetsCount: 1,
    assets: [],
    tasks: [],
    pendingTasksCount: 1,
    completedOrWaivedCount: 0,
    settlement: {
      asOfDate: '2026-12-31',
      hireDate: '2024-01-01',
      unusedLeaveDays: '4',
      dailyBaseWage: '600000',
      estimatedLeavePayoutAmount: '2400000',
      severanceEligible: true,
      severanceReason: 'eligible',
      severanceAmount: '7800000',
      totalEstimatedSettlementAmount: '10200000',
    },
    preExitReadiness: {
      unreturnedAssetsCount: 1,
      pendingLeaveRequestsCount: 2,
      pendingAttendanceCorrectionsCount: 1,
      unconfirmedTimesheetsCount: 1,
      openSalaryAdvancesCount: 1,
      openSalaryAdvanceAmount: '2500000',
      blockingItemsCount: 6,
      draftPayroll: {
        payrollId: RUN_ID,
        month: '2026-12',
        lineId: LINE_ID,
        status: 'draft',
      },
    },
    readyToCompleteTermination: false,
    ...over,
  };
}

function findByTestId(node: ReactNode, testId: string): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findByTestId(item, testId);
      if (hit) return hit;
    }
    return null;
  }
  if (isValidElement(node)) {
    const el = node as ReactElement<Record<string, unknown>>;
    if (el.props['data-testid'] === testId) return el;
    return findByTestId(el.props.children as ReactNode, testId);
  }
  return null;
}

describe('HR Stage 21 S21-2 Pre-Exit Readiness & Final Settlement UI (#8268)', () => {
  beforeEach(() => {
    hookDriver.inTargetComponent = false;
    hookDriver.states = [];
    hookDriver.stateCursor = 0;
    hookDriver.mutations = [];
    hookDriver.mutationCursor = 0;
    cache.current.clear();
    clearanceRemindMock.mockReset();
    syncFinalSettlementMock.mockReset();
    setActiveLocale('vi');
  });

  it('has complete vi/en translations without em or en dashes', () => {
    const viKeys = Object.keys(viMessages.hrStage8d.offboarding).sort();
    const enKeys = Object.keys(en.hrStage8d.offboarding).sort();
    expect(viKeys).toEqual(enKeys);
    expect(viMessages.commands.hr.offboarding.clearance_remind).toBeTruthy();
    expect(en.commands.hr.offboarding.clearance_remind).toBeTruthy();
    expect(viMessages.commands.hr.offboarding.sync_final_settlement).toBeTruthy();
    expect(en.commands.hr.offboarding.sync_final_settlement).toBeTruthy();

    const combined = `${JSON.stringify(viMessages.hrStage8d.offboarding)} ${JSON.stringify(en.hrStage8d.offboarding)} ${JSON.stringify(viMessages.commands.hr.offboarding)} ${JSON.stringify(en.commands.hr.offboarding)}`;
    expect(combined).not.toMatch(/[\u2013\u2014]/u);
  });

  it('renders all 5 pre-exit blocker badges, draft payroll sync button, and clear empty states in vi & en', () => {
    cache.current.setQueryData(
      ['hr', 'offboarding', 'checklist', { employeeId: EMP_ID, endedOn: '2026-12-31' }],
      sampleChecklist(),
    );

    const htmlVi = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrOffboardingPanel employeeId={EMP_ID} defaultEndedOn="2026-12-31" />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(htmlVi).toContain('data-testid="hr-offboarding-pre-exit-readiness"');
    expect(htmlVi).toContain('data-testid="hr-offboarding-blocking-badge"');
    expect(htmlVi).toContain('data-testid="hr-offboarding-blocker-assets"');
    expect(htmlVi).toContain('data-testid="hr-offboarding-blocker-leave"');
    expect(htmlVi).toContain('data-testid="hr-offboarding-blocker-corrections"');
    expect(htmlVi).toContain('data-testid="hr-offboarding-blocker-timesheets"');
    expect(htmlVi).toContain('data-testid="hr-offboarding-blocker-advances"');
    expect(htmlVi).toContain('data-testid="hr-offboarding-clearance-remind-btn"');
    expect(htmlVi).toContain('data-testid="hr-offboarding-sync-settlement-btn"');
    expect(htmlVi).toContain('min-h-11');
    expect(htmlVi).toContain('tabular-nums');

    setActiveLocale('en');
    const htmlEn = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrOffboardingPanel employeeId={EMP_ID} defaultEndedOn="2026-12-31" />
        </I18nProvider>
      </QueryClientProvider>,
    ).replaceAll('&amp;', '&');
    expect(htmlEn).toContain(en.hrStage8d.offboarding.preExitReadinessTitle);
    expect(htmlEn).toContain(en.hrStage8d.offboarding.clearanceRemindBtn);
    expect(htmlEn).toContain(en.hrStage8d.offboarding.syncSettlementBtn);

    // Clear state without draft payroll renders clear badge & no-draft hint without sync button.
    cache.current.setQueryData(
      ['hr', 'offboarding', 'checklist', { employeeId: EMP_ID, endedOn: '2026-12-31' }],
      sampleChecklist({
        unreturnedAssetsCount: 0,
        preExitReadiness: {
          unreturnedAssetsCount: 0,
          pendingLeaveRequestsCount: 0,
          pendingAttendanceCorrectionsCount: 0,
          unconfirmedTimesheetsCount: 0,
          openSalaryAdvancesCount: 0,
          openSalaryAdvanceAmount: '0',
          blockingItemsCount: 0,
          draftPayroll: null,
        },
      }),
    );
    const clearHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrOffboardingPanel employeeId={EMP_ID} defaultEndedOn="2026-12-31" />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(clearHtml).toContain(en.hrStage8d.offboarding.preExitClearBadge);
    expect(clearHtml).toContain('data-testid="hr-offboarding-no-draft-payroll"');
    expect(clearHtml).not.toContain('data-testid="hr-offboarding-sync-settlement-btn"');
  });

  it('triggers clearanceRemind and syncFinalSettlement mutations on click and renders feedback badges', async () => {
    clearanceRemindMock.mockResolvedValueOnce({
      employeeId: EMP_ID,
      blockingItemsCount: 6,
      queuedCount: 2,
      deduplicatedCount: 0,
      skippedNoOptInCount: 0,
    });
    syncFinalSettlementMock.mockResolvedValueOnce({
      employeeId: EMP_ID,
      payrollRunId: RUN_ID,
      month: '2026-12',
      lineId: LINE_ID,
      syncedUnusedLeaveAmount: '2400000',
      syncedSeveranceAmount: '7800000',
      syncedTotalAmount: '10200000',
    });

    cache.current.setQueryData(
      ['hr', 'offboarding', 'checklist', { employeeId: EMP_ID, endedOn: '2026-12-31' }],
      sampleChecklist(),
    );

    let capturedTree: ReactNode = null;
    function Probe() {
      hookDriver.inTargetComponent = true;
      hookDriver.stateCursor = 0;
      hookDriver.mutationCursor = 0;
      try {
        capturedTree = HrOffboardingPanel({ employeeId: EMP_ID, defaultEndedOn: '2026-12-31' });
        return capturedTree;
      } finally {
        hookDriver.inTargetComponent = false;
      }
    }

    renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <Probe />
        </I18nProvider>
      </QueryClientProvider>,
    );

    const remindBtn = findByTestId(capturedTree, 'hr-offboarding-clearance-remind-btn')!;
    const syncBtn = findByTestId(capturedTree, 'hr-offboarding-sync-settlement-btn')!;
    (remindBtn.props.onClick as () => void)();
    (syncBtn.props.onClick as () => void)();

    await Promise.all(hookDriver.mutations.map((m) => m.inFlight));

    expect(clearanceRemindMock).toHaveBeenCalledWith({ employeeId: EMP_ID, targets: 'both' });
    expect(syncFinalSettlementMock).toHaveBeenCalledWith({
      employeeId: EMP_ID,
      payrollRunId: RUN_ID,
      endedOn: '2026-12-31',
      includeUnusedLeave: true,
      includeSeverance: true,
    });

    const afterHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <Probe />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(afterHtml).toContain('data-testid="hr-offboarding-remind-result"');
    expect(afterHtml).toContain('data-testid="hr-offboarding-sync-settlement-done"');
    expect(afterHtml).toContain('2026-12');
  });
});
