// SPDX-License-Identifier: AGPL-3.0-only
// Component and helper tests for Vy Routines Slice 3 UI (#13543, Refs #13366):
// - Pure helpers (Asia/Ho_Chi_Minh timezone formatting, exact micro-USD string conversion, cron presets)
// - VyRoutinesPanel (active/paused/halted list, 1-click starter activation, test-run, pause/resume, archive,
//   unhired fallback & owner/admin-only /$slug/agents gate, zero "Hỏi Ly/Dy/Uy" buttons, recent runs & run detail)
// - VyProgressTimeline & VyActivityDrawer for routine_run delegation hops (Vy -> Ly / Dy / Uy, recordsReadCount,
//   tokenCost, safeTodayHref validation, owner/admin-only enable coworker link)
// - VyWorkspacePage Left Sidebar "Lịch chạy định kỳ" toggle without leaving /$slug/vy
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COWORKER_ROSTER,
  VY_ROUTINE_STARTERS,
  type VyActivityDetailResult,
  type VyRoutineRunDetailView,
  type VyRoutineRunView,
  type VyRoutineView,
  type VyTimelineStep,
} from '@ludy/kernel-contract';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const mockState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  routines: [] as VyRoutineView[],
  runs: [] as VyRoutineRunView[],
  runDetail: null as VyRoutineRunDetailView | null,
  activityDetail: null as VyActivityDetailResult | null,
  coworkers: [
    {
      id: 'ent-gm',
      coworkerKey: 'gm' as const,
      status: 'active' as const,
      externalAgentId: 'ext-gm',
      externalGrantId: 'grant-gm',
      updatedAt: '2026-12-28T00:00:00Z',
      updatedBy: null,
    },
    {
      id: 'ent-finance',
      coworkerKey: 'finance' as const,
      status: 'active' as const,
      externalAgentId: 'ext-ly',
      externalGrantId: 'grant-ly',
      updatedAt: '2026-12-28T00:00:00Z',
      updatedBy: null,
    },
  ] as Array<{
    id: string;
    coworkerKey: 'gm' | 'finance' | 'sales' | 'marketing';
    status: 'active' | 'disabled' | 'suspended';
    externalAgentId: string | null;
    externalGrantId: string | null;
    updatedAt: string;
    updatedBy: string | null;
  }>,
  createHandler: vi.fn<(...args: unknown[]) => Promise<unknown>>(async (input) => ({
    ...(input as Record<string, unknown>),
    id: 'routine-created-1',
    ownerUserId: 'user-1',
    legalEntityId: null,
    status: 'active',
    haltReason: null,
    nextRunAt: '2026-12-29T01:00:00Z',
    lastRunAt: null,
    lastRunStatus: null,
    createdBy: 'user-1',
    createdAt: '2026-12-28T08:00:00Z',
    updatedAt: '2026-12-28T08:00:00Z',
  })),
  updateHandler: vi.fn<(...args: unknown[]) => Promise<unknown>>(async (input) => ({
    ...(input as Record<string, unknown>),
    id: (input as { routineId?: string }).routineId ?? 'routine-1',
  })),
  pauseHandler: vi.fn<(...args: unknown[]) => Promise<unknown>>(async (input) => ({
    id: (input as { routineId: string }).routineId,
    status: 'paused',
  })),
  enableHandler: vi.fn<(...args: unknown[]) => Promise<unknown>>(async (input) => ({
    id: (input as { routineId: string }).routineId,
    status: 'active',
  })),
  archiveHandler: vi.fn<(...args: unknown[]) => Promise<unknown>>(async (input) => ({
    id: (input as { routineId: string }).routineId,
    status: 'archived',
  })),
  runNowHandler: vi.fn<(...args: unknown[]) => Promise<unknown>>(async (input) => ({
    id: 'run-test-1',
    routineId: (input as { routineId: string }).routineId,
    routineName: 'Morning brief',
    ownerUserId: 'user-1',
    triggerKind: 'manual_test',
    triggeredByUserId: 'user-1',
    scheduledFor: '2026-12-28T09:00:00Z',
    executionMode: 'open_core_deterministic',
    executionOwner: 'worker',
    sourceScope: 'org',
    privateRead: false,
    status: 'queued',
    attemptCount: 0,
    leaseExpiresAt: null,
    startedAt: null,
    finishedAt: null,
    wakeDeadlineAt: null,
    tainted: false,
    summary: null,
    deterministicCounts: {},
    aiRunId: null,
    aiTokensUsed: 0,
    aiCostMicrousd: '0',
    linkedTaskId: null,
    externalGrantId: null,
    externalWakeDeliveryId: null,
    errorCode: null,
    createdAt: '2026-12-28T09:00:00Z',
    updatedAt: '2026-12-28T09:00:00Z',
  })),
  draftParseHandler: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({
    title: 'Rà soát công nợ & deal kẹt sáng thứ Hai',
    description: 'Lịch phối hợp Vy + Ly + Dy, luôn chờ duyệt trước hành động R2/R3.',
    scheduleKind: 'weekly',
    cronExpr: '0 8 * * 1',
    scheduleSummary: 'Thứ Hai hàng tuần lúc 08:00 (Asia/Ho_Chi_Minh)',
    timezone: 'Asia/Ho_Chi_Minh',
    coworkers: ['gm', 'finance', 'sales'],
    coworkerPlan: [
      { stepKey: 'vy_today', coworkerKey: 'gm', domainRead: 'today_summary', actionKind: 'none' },
      { stepKey: 'ly_receivables', coworkerKey: 'finance', domainRead: 'finance_receivables', actionKind: 'review_task' },
      { stepKey: 'dy_sales', coworkerKey: 'sales', domainRead: 'crm_sales_week', actionKind: 'review_task' },
    ],
    goalPrompt:
      'Mỗi sáng thứ Hai 8h, nhờ Ly rà công nợ quá hạn + Dy rà deal kẹt trên 7 ngày, tổng hợp bảng đề xuất cho anh duyệt',
    approvalMode: 'safe_default',
    unhiredPolicy: 'deterministic_fallback',
    maxProposalsPerRun: 15,
    source: 'ai',
    aiState: 'used',
    tainted: true,
  })),
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    children?: ReactNode;
    [key: string]: unknown;
  }) => {
    const href = to.replace(/\$(\w+)/g, (_m, key: string) => params?.[key] ?? '');
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  },
  useNavigate: () => vi.fn(),
  useParams: () => ({ slug: 'test-org' }),
}));

vi.mock('../src/lib/stream-hook.ts', () => ({
  useStreamLive: () => true,
  SAFETY_POLL_MS: 120_000,
  pollEvery: () => false,
}));

vi.mock('../src/lib/auth.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/auth.ts')>();
  return {
    ...actual,
    getConfig: () => ({
      authUrl: 'https://auth.example.test',
      authAnonKey: null,
      aiEnabled: true,
      inboundEnabled: false,
      mailEnabled: false,
      modules: [],
      mcpEnabled: true,
      externalAgentProvisioning: true,
    }),
  };
});

vi.mock('../src/lib/permissions.ts', () => ({
  useOrgPermissions: () => ({ orgDetail: { isSuccess: true, data: { baseCurrency: 'VND' } }, canUseVy: true }),
}));

vi.mock('../src/lib/coworker-chat.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/coworker-chat.ts')>();
  return {
    ...actual,
    listCoworkers: vi.fn(async () => ({
      enabled: true,
      provisioningEnabled: true,
      coworkers: mockState.coworkers,
    })),
    listThreads: vi.fn(async () => ({ threads: [] })),
    listEvents: vi.fn(async () => ({ events: [] })),
    listCoworkerAttachments: vi.fn(async () => ({ attachments: [] })),
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement: h } = await import('react');
  return {
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) => (open ? h('div', { 'data-mock-dialog': 'true' }, children) : null),
    DialogContent: ({ children, closeLabel: _c, ...rest }: { children?: ReactNode; closeLabel?: string; [k: string]: unknown }) =>
      h('div', rest, children),
    DialogHeader: ({ children }: { children?: ReactNode }) => h('div', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => h('div', null, children),
  };
});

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
  mockState.qc = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'key' || prop === 'queryKey') return () => path;
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            if (path[0] === 'vy' && path[1] === 'routines' && path[2] === 'list') {
              return { queryKey: path, queryFn: () => Promise.resolve(mockState.routines) };
            }
            if (path[0] === 'vy' && path[1] === 'routines' && path[2] === 'runsList') {
              return { queryKey: path, queryFn: () => Promise.resolve(mockState.runs) };
            }
            if (path[0] === 'vy' && path[1] === 'routines' && path[2] === 'runDetail') {
              return {
                queryKey: [...path, opts?.input?.runId ?? 'none'],
                queryFn: () =>
                  mockState.runDetail
                    ? Promise.resolve(mockState.runDetail)
                    : Promise.reject(new Error('Run not found')),
              };
            }
            if (path[0] === 'vy' && path[1] === 'activity' && path[2] === 'detail') {
              return {
                queryKey: [...path, mockState.activityDetail?.subjectId ?? 'none'],
                queryFn: () =>
                  mockState.activityDetail
                    ? Promise.resolve(mockState.activityDetail)
                    : Promise.reject(new Error('Activity not found')),
              };
            }
            if (path[0] === 'me' && path[1] === 'get') {
              return {
                queryKey: path,
                queryFn: () =>
                  Promise.resolve({
                    displayName: 'Lan',
                    orgs: [{ slug: 'test-org', orgId: 'org-1', name: 'Test Org', role: 'owner' }],
                  }),
              };
            }
            if (path[0] === 'today' && path[1] === 'list') {
              return {
                queryKey: path,
                queryFn: () =>
                  Promise.resolve({
                    items: [],
                    coworkers: { gm: 'Vy', finance: 'Ly', sales: 'Dy', marketing: 'Uy' },
                    dropped: 0,
                    truncated: 0,
                    failed: 0,
                  }),
              };
            }
            if (path[0] === 'ai' && path[1] === 'meter') {
              return {
                queryKey: path,
                queryFn: () => Promise.resolve({ aiOn: true, percent: 10, state: 'ok', scope: 'org', resetAt: '2026-12-31T00:00:00Z' }),
              };
            }
            if (path[0] === 'tasks' && path[1] === 'list') return { queryKey: path, queryFn: () => Promise.resolve([]) };
            if (path[0] === 'inbox' && path[1] === 'list') return { queryKey: path, queryFn: () => Promise.resolve([]) };
            if (path[0] === 'chart' && path[1] === 'get') return { queryKey: path, queryFn: () => Promise.resolve({ agents: [] }) };
            if (path[0] === 'chart' && path[1] === 'templates') return { queryKey: path, queryFn: () => Promise.resolve([]) };
            return { queryKey: path, queryFn: () => Promise.reject(new Error('not mocked')) };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts?: { onSuccess?: (data: unknown, vars: unknown) => void; onError?: (e: unknown) => void; onSettled?: () => void }) => ({
            mutationFn: async (vars: unknown) => {
              if (path[0] === 'vy' && path[1] === 'routines' && path[2] === 'create') return await mockState.createHandler(vars);
              if (path[0] === 'vy' && path[1] === 'routines' && path[2] === 'update') return await mockState.updateHandler(vars);
              if (path[0] === 'vy' && path[1] === 'routines' && path[2] === 'pause') return await mockState.pauseHandler(vars);
              if (path[0] === 'vy' && path[1] === 'routines' && path[2] === 'enable') return await mockState.enableHandler(vars);
              if (path[0] === 'vy' && path[1] === 'routines' && path[2] === 'archive') return await mockState.archiveHandler(vars);
              if (path[0] === 'vy' && path[1] === 'routines' && path[2] === 'runNow') return await mockState.runNowHandler(vars);
              if (path[0] === 'vy' && path[1] === 'routines' && path[2] === 'draftParse') return await mockState.draftParseHandler(vars);
              return {};
            },
            onSuccess: opts?.onSuccess,
            onError: opts?.onError,
            onSettled: opts?.onSettled,
          });
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: mockState.qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
    fetchStreamTicket: vi.fn(async () => 'ticket'),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  buildScheduleCronFromPreset,
  extractRoutineCoworkers,
  findUnhiredAddOnCoworkers,
  formatMicroUsdToUsdString,
  formatRoutineDateTimeInTimezone,
  isPrivateHrPulseStarter,
  isRoutineStarterActive,
  parseSchedulePresetFromRoutine,
  resolveStarterPersistedKind,
} = await import('../src/lib/vy-routines.ts');
const { VyRoutinesPanel } = await import('../src/components/vy/vy-routines-panel.tsx');
const { VyProgressTimeline } = await import('../src/components/vy/vy-progress-timeline.tsx');
const { VyActivityDrawer } = await import('../src/components/vy/vy-activity-drawer.tsx');
const { VyWorkspacePage } = await import('../src/routes/vy-workspace.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function typeInput(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function makeRoutine(overrides: Partial<VyRoutineView> = {}): VyRoutineView {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    ownerUserId: 'user-1',
    legalEntityId: null,
    name: 'Tổng hợp sáng & kiểm tra quá hạn',
    description: 'Vy phối hợp Ly và Dy mỗi sáng.',
    instruction: 'Tổng hợp việc ưu tiên, công nợ quá hạn và cơ hội bán hàng.',
    starterKind: 'morning_executive_brief',
    scheduleKind: 'weekdays',
    scheduleCron: '0 8 * * 1-5',
    timezone: 'Asia/Ho_Chi_Minh',
    coworkerPlan: [
      { stepKey: 'vy_today', coworkerKey: 'gm', domainRead: 'today_summary', actionKind: 'none' },
      { stepKey: 'ly_finance', coworkerKey: 'finance', domainRead: 'finance_overview', actionKind: 'none' },
      { stepKey: 'dy_sales', coworkerKey: 'sales', domainRead: 'crm_sales_week', actionKind: 'none' },
    ],
    unhiredPolicy: 'deterministic_fallback',
    maxProposalsPerRun: 15,
    status: 'active',
    haltReason: null,
    nextRunAt: '2026-12-29T01:00:00Z',
    lastRunAt: '2026-12-28T01:00:00Z',
    lastRunStatus: 'completed',
    createdBy: 'user-1',
    createdAt: '2026-12-27T01:00:00Z',
    updatedAt: '2026-12-28T01:00:00Z',
    ...overrides,
  };
}

function makeRun(overrides: Partial<VyRoutineRunView> = {}): VyRoutineRunView {
  return {
    id: '22222222-2222-4222-8222-222222222222',
    routineId: '11111111-1111-4111-8111-111111111111',
    routineName: 'Tổng hợp sáng & kiểm tra quá hạn',
    ownerUserId: 'user-1',
    triggerKind: 'manual_test',
    triggeredByUserId: 'user-1',
    scheduledFor: '2026-12-28T01:00:00Z',
    executionMode: 'open_core_metered_ai',
    executionOwner: 'worker',
    sourceScope: 'org',
    privateRead: false,
    status: 'waiting_approval',
    attemptCount: 1,
    leaseExpiresAt: null,
    startedAt: '2026-12-28T01:00:02Z',
    finishedAt: '2026-12-28T01:00:15Z',
    wakeDeadlineAt: null,
    tainted: true,
    summary: 'Đã rà soát 12 hóa đơn quá hạn và 4 deal kẹt trên 7 ngày.',
    deterministicCounts: { overdueInvoices: 12 },
    aiRunId: null,
    aiTokensUsed: 640,
    aiCostMicrousd: '12500',
    linkedTaskId: '33333333-3333-4333-8333-333333333333',
    externalGrantId: null,
    externalWakeDeliveryId: null,
    errorCode: null,
    createdAt: '2026-12-28T01:00:00Z',
    updatedAt: '2026-12-28T01:00:15Z',
    ...overrides,
  };
}

describe('Vy Routines helpers (#13543)', () => {
  it('formats micro-USD strings without floating-point drift and formats timestamps in Asia/Ho_Chi_Minh', () => {
    expect(formatMicroUsdToUsdString('0')).toBe('0');
    expect(formatMicroUsdToUsdString('12500')).toBe('0.0125');
    expect(formatMicroUsdToUsdString('1000000')).toBe('1');
    expect(formatMicroUsdToUsdString('2500001')).toBe('2.500001');
    expect(formatMicroUsdToUsdString('invalid')).toBe('0');

    // 2026-12-29T01:00:00Z is 08:00 in Asia/Ho_Chi_Minh (UTC+7).
    const formatted = formatRoutineDateTimeInTimezone('2026-12-29T01:00:00Z', 'Asia/Ho_Chi_Minh', 'vi');
    expect(formatted).toContain('08:00');
  });

  it('builds and parses schedule presets and resolves unhired add-on coworkers', () => {
    expect(
      buildScheduleCronFromPreset({
        scheduleKind: 'weekdays',
        hour: 8,
        minute: 15,
        weekday: 1,
        dayOfMonth: 1,
        customCron: '',
      }),
    ).toEqual({ scheduleKind: 'weekdays', scheduleCron: '15 8 * * 1-5' });

    expect(parseSchedulePresetFromRoutine({ scheduleKind: 'weekly', scheduleCron: '30 9 * * 3' })).toMatchObject({
      scheduleKind: 'weekly',
      hour: 9,
      minute: 30,
      weekday: 3,
    });
    expect(parseSchedulePresetFromRoutine({ scheduleKind: 'weekly', scheduleCron: '0 9 * * 1,3' })).toMatchObject({
      scheduleKind: 'custom_cron',
      customCron: '0 9 * * 1,3',
    });
    expect(parseSchedulePresetFromRoutine({ scheduleKind: 'monthly', scheduleCron: '0 9 31 * *' })).toMatchObject({
      scheduleKind: 'custom_cron',
      customCron: '0 9 31 * *',
    });

    const coworkers = extractRoutineCoworkers(VY_ROUTINE_STARTERS[0]!.coworkerPlan);
    expect(coworkers).toEqual(['gm', 'finance', 'sales']);

    const unhired = findUnhiredAddOnCoworkers(coworkers, mockState.coworkers, true);
    expect(unhired).toEqual(['sales']);

    const hrStarter = VY_ROUTINE_STARTERS.find((s) => s.starterKind === 'weekly_hr_operations_pulse');
    expect(hrStarter).toBeDefined();
    expect(isPrivateHrPulseStarter(hrStarter!)).toBe(true);
    expect(resolveStarterPersistedKind(hrStarter!)).toBe('custom');
    expect(hrStarter!.coworkerPlan).toEqual([
      { stepKey: 'vy_hr_pulse', coworkerKey: 'gm', domainRead: 'hr_operations_pulse', actionKind: 'none' },
    ]);

    const unrelatedCustom = makeRoutine({
      id: 'r-custom-other',
      starterKind: 'custom',
      status: 'active',
      coworkerPlan: [{ stepKey: 'vy_today', coworkerKey: 'gm', domainRead: 'today_summary', actionKind: 'none' }],
    });
    const hrCustomActive = makeRoutine({
      id: 'r-custom-hr',
      starterKind: 'custom',
      status: 'active',
      coworkerPlan: [{ stepKey: 'vy_hr_pulse', coworkerKey: 'gm', domainRead: 'hr_operations_pulse', actionKind: 'none' }],
    });
    const hrCustomArchived = makeRoutine({
      ...hrCustomActive,
      id: 'r-custom-hr-archived',
      status: 'archived',
    });
    expect(isRoutineStarterActive(hrStarter!, [unrelatedCustom])).toBe(false);
    expect(isRoutineStarterActive(hrStarter!, [hrCustomArchived])).toBe(false);
    expect(isRoutineStarterActive(hrStarter!, [unrelatedCustom, hrCustomActive])).toBe(true);

    const signStarter = VY_ROUTINE_STARTERS.find((s) => s.starterKind === 'weekly_sign_ops_pulse');
    expect(signStarter).toBeDefined();
    expect(isPrivateHrPulseStarter(signStarter!)).toBe(false);
    expect(resolveStarterPersistedKind(signStarter!)).toBe('custom');
    expect(signStarter!.coworkerPlan).toEqual([
      { stepKey: 'vy_sign_ops', coworkerKey: 'gm', domainRead: 'sign_ops_pulse', actionKind: 'none' },
    ]);
    const signCustomActive = makeRoutine({
      id: 'r-custom-sign',
      starterKind: 'custom',
      status: 'active',
      coworkerPlan: [{ stepKey: 'vy_sign_ops', coworkerKey: 'gm', domainRead: 'sign_ops_pulse', actionKind: 'none' }],
    });
    expect(isRoutineStarterActive(signStarter!, [unrelatedCustom, hrCustomActive])).toBe(false);
    expect(isRoutineStarterActive(signStarter!, [signCustomActive])).toBe(true);

    // Wave 41-5 (#14020): monthly finance close check starter persists as 'custom' (0 migrations).
    const closeStarter = VY_ROUTINE_STARTERS.find((s) => s.starterKind === 'monthly_finance_close_check');
    expect(closeStarter).toBeDefined();
    expect(isPrivateHrPulseStarter(closeStarter!)).toBe(false);
    expect(resolveStarterPersistedKind(closeStarter!)).toBe('custom');
    expect(closeStarter!.scheduleKind).toBe('monthly');
    expect(closeStarter!.scheduleCron).toBe('0 8 1 * *');
    expect(closeStarter!.coworkerPlan).toEqual([
      { stepKey: 'ly_month_close', coworkerKey: 'finance', domainRead: 'finance_month_close_status', actionKind: 'none' },
    ]);
    const closeCustomActive = makeRoutine({
      id: 'r-custom-close',
      starterKind: 'custom',
      status: 'active',
      scheduleKind: 'monthly',
      scheduleCron: '0 8 1 * *',
      coworkerPlan: [{ stepKey: 'ly_month_close', coworkerKey: 'finance', domainRead: 'finance_month_close_status', actionKind: 'none' }],
    });
    expect(isRoutineStarterActive(closeStarter!, [unrelatedCustom, signCustomActive])).toBe(false);
    expect(isRoutineStarterActive(closeStarter!, [closeCustomActive])).toBe(true);

    // Wave 42-1 (#14044): weekly cash-flow risk check starter persists as 'custom' (0 migrations).
    const cashRiskStarter = VY_ROUTINE_STARTERS.find((s) => s.starterKind === 'weekly_cash_risk_check');
    expect(cashRiskStarter).toBeDefined();
    expect(isPrivateHrPulseStarter(cashRiskStarter!)).toBe(false);
    expect(resolveStarterPersistedKind(cashRiskStarter!)).toBe('custom');
    expect(cashRiskStarter!.scheduleKind).toBe('weekly');
    expect(cashRiskStarter!.scheduleCron).toBe('0 8 * * 2');
    expect(cashRiskStarter!.coworkerPlan).toEqual([
      { stepKey: 'ly_cash_risk', coworkerKey: 'finance', domainRead: 'finance_cash_risk', actionKind: 'none' },
    ]);
    const cashRiskCustomActive = makeRoutine({
      id: 'r-custom-cash-risk',
      starterKind: 'custom',
      status: 'active',
      scheduleKind: 'weekly',
      scheduleCron: '0 8 * * 2',
      coworkerPlan: [{ stepKey: 'ly_cash_risk', coworkerKey: 'finance', domainRead: 'finance_cash_risk', actionKind: 'none' }],
    });
    expect(isRoutineStarterActive(cashRiskStarter!, [unrelatedCustom, closeCustomActive])).toBe(false);
    expect(isRoutineStarterActive(cashRiskStarter!, [cashRiskCustomActive])).toBe(true);

    // Wave 50-4 (#14387): cross-module read-only morning_ops_executive_digest persists as 'custom' (0 migrations).
    const digestStarter = VY_ROUTINE_STARTERS.find((s) => s.starterKind === 'morning_ops_executive_digest');
    expect(digestStarter).toBeDefined();
    expect(isPrivateHrPulseStarter(digestStarter!)).toBe(true);
    expect(resolveStarterPersistedKind(digestStarter!)).toBe('custom');
    expect(digestStarter!.scheduleKind).toBe('weekdays');
    expect(digestStarter!.scheduleCron).toBe('0 8 * * 1-5');
    expect(digestStarter!.coworkerPlan).toEqual([
      { stepKey: 'vy_finance_overview', coworkerKey: 'gm', domainRead: 'finance_overview', actionKind: 'none' },
      { stepKey: 'vy_hr_pulse', coworkerKey: 'gm', domainRead: 'hr_operations_pulse', actionKind: 'none' },
      { stepKey: 'vy_sign_ops', coworkerKey: 'gm', domainRead: 'sign_ops_pulse', actionKind: 'none' },
    ]);
    const digestCustomActive = makeRoutine({
      id: 'r-custom-morning-ops',
      ownerUserId: 'user-owner-1',
      starterKind: 'custom',
      status: 'active',
      scheduleKind: 'weekdays',
      scheduleCron: '0 8 * * 1-5',
      coworkerPlan: [...digestStarter!.coworkerPlan],
    });
    expect(isRoutineStarterActive(digestStarter!, [hrCustomActive, signCustomActive], 'user-owner-1')).toBe(false);
    expect(isRoutineStarterActive(digestStarter!, [digestCustomActive], 'user-other-2')).toBe(false);
    expect(isRoutineStarterActive(digestStarter!, [digestCustomActive], 'user-owner-1')).toBe(true);

    // Wave 55-4 (#14503): cross-module read-only monthly_ops_close_pulse persists as 'custom' (0 migrations).
    const closePulseStarter = VY_ROUTINE_STARTERS.find((s) => s.starterKind === 'monthly_ops_close_pulse');
    expect(closePulseStarter).toBeDefined();
    expect(isPrivateHrPulseStarter(closePulseStarter!)).toBe(true);
    expect(resolveStarterPersistedKind(closePulseStarter!)).toBe('custom');
    expect(closePulseStarter!.scheduleKind).toBe('monthly');
    expect(closePulseStarter!.scheduleCron).toBe('0 8 1 * *');
    expect(closePulseStarter!.coworkerPlan).toEqual([
      { stepKey: 'vy_month_close', coworkerKey: 'gm', domainRead: 'finance_month_close_status', actionKind: 'none' },
      { stepKey: 'vy_hr_pulse', coworkerKey: 'gm', domainRead: 'hr_operations_pulse', actionKind: 'none' },
      { stepKey: 'vy_sign_ops', coworkerKey: 'gm', domainRead: 'sign_ops_pulse', actionKind: 'none' },
    ]);
    const closePulseCustomActive = makeRoutine({
      id: 'r-custom-monthly-ops-close',
      ownerUserId: 'user-owner-1',
      starterKind: 'custom',
      status: 'active',
      scheduleKind: 'monthly',
      scheduleCron: '0 8 1 * *',
      coworkerPlan: [...closePulseStarter!.coworkerPlan],
    });
    expect(isRoutineStarterActive(closePulseStarter!, [digestCustomActive, closeCustomActive], 'user-owner-1')).toBe(false);
    expect(isRoutineStarterActive(closePulseStarter!, [closePulseCustomActive], 'user-other-2')).toBe(false);
    expect(isRoutineStarterActive(closePulseStarter!, [closePulseCustomActive], 'user-owner-1')).toBe(true);

    // Wave 57-5 (#14532): cross-module read-only weekly_compliance_and_contracts_check persists as 'custom' (0 migrations).
    const complianceStarter = VY_ROUTINE_STARTERS.find((s) => s.starterKind === 'weekly_compliance_and_contracts_check');
    expect(complianceStarter).toBeDefined();
    expect(isPrivateHrPulseStarter(complianceStarter!)).toBe(true);
    expect(resolveStarterPersistedKind(complianceStarter!)).toBe('custom');
    expect(complianceStarter!.scheduleKind).toBe('weekly');
    expect(complianceStarter!.scheduleCron).toBe('30 8 * * 1');
    expect(complianceStarter!.coworkerPlan).toEqual([
      { stepKey: 'vy_tax_calendar', coworkerKey: 'gm', domainRead: 'finance_tax_calendar_readiness', actionKind: 'none' },
      { stepKey: 'vy_hr_pulse', coworkerKey: 'gm', domainRead: 'hr_operations_pulse', actionKind: 'none' },
      { stepKey: 'vy_sign_ops', coworkerKey: 'gm', domainRead: 'sign_ops_pulse', actionKind: 'none' },
    ]);
    const complianceCustomActive = makeRoutine({
      id: 'r-custom-weekly-compliance',
      ownerUserId: 'user-owner-1',
      starterKind: 'custom',
      status: 'active',
      scheduleKind: 'weekly',
      scheduleCron: '30 8 * * 1',
      coworkerPlan: [...complianceStarter!.coworkerPlan],
    });
    expect(isRoutineStarterActive(complianceStarter!, [digestCustomActive, closePulseCustomActive], 'user-owner-1')).toBe(false);
    expect(isRoutineStarterActive(complianceStarter!, [complianceCustomActive], 'user-other-2')).toBe(false);
    expect(isRoutineStarterActive(complianceStarter!, [complianceCustomActive], 'user-owner-1')).toBe(true);
  });
});

describe('Vy Routines Slice 3 UI (#13543)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    mockState.qc.clear();
    mockState.routines = [];
    mockState.runs = [];
    mockState.runDetail = null;
    mockState.activityDetail = null;
    mockState.createHandler.mockClear();
    mockState.updateHandler.mockClear();
    mockState.pauseHandler.mockClear();
    mockState.enableHandler.mockClear();
    mockState.archiveHandler.mockClear();
    mockState.runNowHandler.mockClear();
    mockState.draftParseHandler.mockClear();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    setActiveLocale('vi');
  });

  async function flush(ticks = 8): Promise<void> {
    for (let i = 0; i < ticks; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
  }

  async function mountNode(node: ReactNode, locale: 'vi' | 'en' = 'vi'): Promise<FakeDomNode> {
    setActiveLocale(locale);
    domHarness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.qc}>
          <I18nProvider>{node}</I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flush();
    return container;
  }

  it('renders active/paused/halted routines, supports pause/resume, test-run, archive, and obeys PageHeader (i) dedupe', async () => {
    const activeRoutine = makeRoutine({ id: 'r-active', status: 'active' });
    const pausedRoutine = makeRoutine({
      id: 'r-paused',
      name: 'Rà soát công nợ tuần',
      status: 'paused',
      nextRunAt: null,
    });
    const haltedRoutine = makeRoutine({
      id: 'r-halted',
      name: 'Rà soát deal kẹt',
      status: 'halted_permission',
      haltReason: 'owner_lost_vy_use',
      nextRunAt: null,
    });
    mockState.routines = [activeRoutine, pausedRoutine, haltedRoutine];
    const onInspect = vi.fn();

    const container = await mountNode(
      <VyRoutinesPanel
        orgId="org-1"
        slug="test-org"
        currentUserId="user-owner-1"
        canUseVy={true}
        canMutateRoutines={true}
        canManageCoworkers={true}
        coworkerNames={COWORKER_ROSTER}
        onBackToChat={vi.fn()}
        onInspectRoutineRun={onInspect}
      />,
    );

    // PageHeader renders H1 + (i) InfoPopover trigger without duplicate static subtitle below H1.
    const h1 = container.querySelector('h1');
    expect(h1?.textContent).toBe('Lịch chạy định kỳ');
    expect(container.querySelector('[data-slot="info-popover-trigger"]')).not.toBeNull();

    // Status pills & Asia/Ho_Chi_Minh next run time.
    expect(container.querySelector('[data-testid="vy-routine-status-r-active"]')?.textContent).toBe('Đang chạy');
    expect(container.querySelector('[data-testid="vy-routine-status-r-paused"]')?.textContent).toBe('Tạm dừng');
    expect(container.querySelector('[data-testid="vy-routine-status-r-halted"]')?.textContent).toBe('Tạm ngưng do quyền/công tắc');
    expect(container.querySelector('[data-testid="vy-routine-next-run-r-active"]')?.textContent).toContain('08:00');
    expect(container.querySelector('[data-testid="vy-routine-halt-reason-r-halted"]')).not.toBeNull();

    // Hard DESIGN.md 1.1 check: zero "Hỏi Ly/Dy/Uy" buttons anywhere.
    const text = container.textContent || '';
    expect(text).not.toContain('Hỏi Ly');
    expect(text).not.toContain('Hỏi Dy');
    expect(text).not.toContain('Hỏi Uy');

    // 1-click "Chạy thử ngay" triggers runNow(dryRun: true) and inspects the created run.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="vy-routine-run-now-r-active"]')!);
    });
    await flush();
    expect(mockState.runNowHandler).toHaveBeenCalledWith({ routineId: 'r-active', dryRun: true });
    expect(onInspect).toHaveBeenCalledWith('run-test-1', 'org-1');

    // 1-click Pause on active routine and Resume on paused routine.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="vy-routine-toggle-status-r-active"]')!);
    });
    await flush();
    expect(mockState.pauseHandler).toHaveBeenCalledWith({ routineId: 'r-active' });

    await act(async () => {
      clickNode(container.querySelector('[data-testid="vy-routine-toggle-status-r-paused"]')!);
    });
    await flush();
    expect(mockState.enableHandler).toHaveBeenCalledWith({ routineId: 'r-paused' });

    // Owner/admin resuming a routine halted for owner_lost_vy_use takes over ownership explicitly.
    const haltedResumeBtn = container.querySelector('[data-testid="vy-routine-toggle-status-r-halted"]')!;
    expect(haltedResumeBtn.textContent).toBe('Tiếp quản & bật lại');
    await act(async () => {
      clickNode(haltedResumeBtn);
    });
    await flush();
    expect(mockState.enableHandler).toHaveBeenCalledWith({ routineId: 'r-halted', ownerUserId: 'user-owner-1' });

    // 2-step delete (archive).
    await act(async () => {
      clickNode(container.querySelector('[data-testid="vy-routine-archive-r-paused"]')!);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="vy-routine-archive-confirm-r-paused"]')!);
    });
    await flush();
    expect(mockState.archiveHandler).toHaveBeenCalledWith({ routineId: 'r-paused' });
  });

  it('renders all starters with dynamic heading count, activates in 1 click, gates /$slug/agents and private HR starter strictly to owner/admin', async () => {
    // 1. Owner/admin sees /$slug/agents link for starters with unhired Dy/Uy.
    const ownerContainer = await mountNode(
      <VyRoutinesPanel
        orgId="org-1"
        slug="test-org"
        canUseVy={true}
        canMutateRoutines={true}
        canManageCoworkers={true}
        coworkerNames={COWORKER_ROSTER}
        onBackToChat={vi.fn()}
        onInspectRoutineRun={vi.fn()}
      />,
    );

    const startersHeading = ownerContainer.querySelector('#vy-routines-starters-heading')?.textContent ?? '';
    expect(startersHeading).toBe(`${String(VY_ROUTINE_STARTERS.length)} mẫu lịch chạy gợi ý (bật nhanh trong 30 giây)`);
    expect(startersHeading).toContain('13');
    expect(startersHeading).not.toMatch(/^6\b/);

    for (const starter of VY_ROUTINE_STARTERS) {
      expect(ownerContainer.querySelector(`[data-testid="vy-starter-card-${starter.starterKind}"]`)).not.toBeNull();
    }

    // Dy (sales) is unhired in mockState.coworkers -> fallback note + owner/admin link to /test-org/agents.
    expect(ownerContainer.querySelector('[data-testid="vy-starter-unhired-note-weekly_pipeline_stale_deals"]')).not.toBeNull();
    const agentsLink = ownerContainer.querySelector('[data-testid="vy-starter-activate-agents-weekly_pipeline_stale_deals"]');
    expect(agentsLink?.getAttribute('href')).toBe('/test-org/agents');

    // 1-click activation calls create with Asia/Ho_Chi_Minh defaults.
    await act(async () => {
      clickNode(ownerContainer.querySelector('[data-testid="vy-starter-activate-weekly_pipeline_stale_deals"]')!);
    });
    await flush();
    expect(mockState.createHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        starterKind: 'weekly_pipeline_stale_deals',
        timezone: 'Asia/Ho_Chi_Minh',
        unhiredPolicy: 'deterministic_fallback',
      }),
    );

    // Zero-setup HR operations pulse starter persists as 'custom' (0 migrations) with Vy ('gm') only.
    mockState.createHandler.mockClear();
    await act(async () => {
      clickNode(ownerContainer.querySelector('[data-testid="vy-starter-activate-weekly_hr_operations_pulse"]')!);
    });
    await flush();
    expect(mockState.createHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        starterKind: 'custom',
        timezone: 'Asia/Ho_Chi_Minh',
        coworkerPlan: [
          { stepKey: 'vy_hr_pulse', coworkerKey: 'gm', domainRead: 'hr_operations_pulse', actionKind: 'none' },
        ],
      }),
    );
    expect(ownerContainer.querySelector('[data-testid="vy-starter-admin-only-weekly_hr_operations_pulse"]')).toBeNull();

    // Zero-setup eSign ops pulse starter persists as 'custom' (0 migrations) with Vy ('gm') only.
    mockState.createHandler.mockClear();
    await act(async () => {
      clickNode(ownerContainer.querySelector('[data-testid="vy-starter-activate-weekly_sign_ops_pulse"]')!);
    });
    await flush();
    expect(mockState.createHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        starterKind: 'custom',
        timezone: 'Asia/Ho_Chi_Minh',
        coworkerPlan: [
          { stepKey: 'vy_sign_ops', coworkerKey: 'gm', domainRead: 'sign_ops_pulse', actionKind: 'none' },
        ],
      }),
    );

    // Wave 41-1 (#14016): zero-setup tax calendar readiness starter persists as 'custom' (0 migrations).
    mockState.createHandler.mockClear();
    await act(async () => {
      clickNode(ownerContainer.querySelector('[data-testid="vy-starter-activate-weekly_tax_calendar_readiness"]')!);
    });
    await flush();
    expect(mockState.createHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        starterKind: 'custom',
        timezone: 'Asia/Ho_Chi_Minh',
        coworkerPlan: [
          { stepKey: 'ly_tax_calendar', coworkerKey: 'finance', domainRead: 'finance_tax_calendar_readiness', actionKind: 'none' },
        ],
      }),
    );

    // Wave 41-5 (#14020): monthly finance close check starter persists as 'custom' (0 migrations).
    mockState.createHandler.mockClear();
    await act(async () => {
      clickNode(ownerContainer.querySelector('[data-testid="vy-starter-activate-monthly_finance_close_check"]')!);
    });
    await flush();
    expect(mockState.createHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        starterKind: 'custom',
        scheduleKind: 'monthly',
        scheduleCron: '0 8 1 * *',
        timezone: 'Asia/Ho_Chi_Minh',
        coworkerPlan: [
          { stepKey: 'ly_month_close', coworkerKey: 'finance', domainRead: 'finance_month_close_status', actionKind: 'none' },
        ],
      }),
    );

    // Wave 42-1 (#14044): weekly cash-flow risk check starter persists as 'custom' (0 migrations).
    const cashRiskCard = ownerContainer.querySelector('[data-testid="vy-starter-card-weekly_cash_risk_check"]');
    expect(cashRiskCard).not.toBeNull();
    expect(cashRiskCard?.textContent).not.toContain('Hỏi Ly');
    mockState.createHandler.mockClear();
    await act(async () => {
      clickNode(ownerContainer.querySelector('[data-testid="vy-starter-activate-weekly_cash_risk_check"]')!);
    });
    await flush();
    expect(mockState.createHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        starterKind: 'custom',
        scheduleKind: 'weekly',
        scheduleCron: '0 8 * * 2',
        timezone: 'Asia/Ho_Chi_Minh',
        coworkerPlan: [
          { stepKey: 'ly_cash_risk', coworkerKey: 'finance', domainRead: 'finance_cash_risk', actionKind: 'none' },
        ],
      }),
    );

    // Wave 50-4 (#14387): cross-module morning_ops_executive_digest persists as 'custom' under Vy ('gm') only.
    const digestCard = ownerContainer.querySelector('[data-testid="vy-starter-card-morning_ops_executive_digest"]');
    expect(digestCard).not.toBeNull();
    expect(digestCard?.textContent).not.toContain('Hỏi Ly');
    expect(digestCard?.textContent).not.toContain('Hỏi Uy');
    expect(digestCard?.textContent).not.toContain('Hỏi Dy');
    mockState.createHandler.mockClear();
    await act(async () => {
      clickNode(ownerContainer.querySelector('[data-testid="vy-starter-activate-morning_ops_executive_digest"]')!);
    });
    await flush();
    expect(mockState.createHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        starterKind: 'custom',
        scheduleKind: 'weekdays',
        scheduleCron: '0 8 * * 1-5',
        timezone: 'Asia/Ho_Chi_Minh',
        coworkerPlan: [
          { stepKey: 'vy_finance_overview', coworkerKey: 'gm', domainRead: 'finance_overview', actionKind: 'none' },
          { stepKey: 'vy_hr_pulse', coworkerKey: 'gm', domainRead: 'hr_operations_pulse', actionKind: 'none' },
          { stepKey: 'vy_sign_ops', coworkerKey: 'gm', domainRead: 'sign_ops_pulse', actionKind: 'none' },
        ],
      }),
    );
    expect(ownerContainer.querySelector('[data-testid="vy-starter-admin-only-morning_ops_executive_digest"]')).toBeNull();

    // Wave 55-4 (#14503): cross-module monthly_ops_close_pulse persists as 'custom' under Vy ('gm') only.
    const closePulseCard = ownerContainer.querySelector('[data-testid="vy-starter-card-monthly_ops_close_pulse"]');
    expect(closePulseCard).not.toBeNull();
    expect(closePulseCard?.textContent).not.toContain('Hỏi Ly');
    expect(closePulseCard?.textContent).not.toContain('Hỏi Uy');
    expect(closePulseCard?.textContent).not.toContain('Hỏi Dy');
    expect(closePulseCard?.textContent).not.toContain('Hỏi My');
    expect(closePulseCard?.textContent).not.toContain('Hỏi Ty');
    mockState.createHandler.mockClear();
    await act(async () => {
      clickNode(ownerContainer.querySelector('[data-testid="vy-starter-activate-monthly_ops_close_pulse"]')!);
    });
    await flush();
    expect(mockState.createHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        starterKind: 'custom',
        scheduleKind: 'monthly',
        scheduleCron: '0 8 1 * *',
        timezone: 'Asia/Ho_Chi_Minh',
        coworkerPlan: [
          { stepKey: 'vy_month_close', coworkerKey: 'gm', domainRead: 'finance_month_close_status', actionKind: 'none' },
          { stepKey: 'vy_hr_pulse', coworkerKey: 'gm', domainRead: 'hr_operations_pulse', actionKind: 'none' },
          { stepKey: 'vy_sign_ops', coworkerKey: 'gm', domainRead: 'sign_ops_pulse', actionKind: 'none' },
        ],
      }),
    );
    expect(ownerContainer.querySelector('[data-testid="vy-starter-admin-only-monthly_ops_close_pulse"]')).toBeNull();

    // Wave 57-5 (#14532): cross-module weekly_compliance_and_contracts_check persists as 'custom' under Vy ('gm') only.
    const complianceCard = ownerContainer.querySelector('[data-testid="vy-starter-card-weekly_compliance_and_contracts_check"]');
    expect(complianceCard).not.toBeNull();
    expect(complianceCard?.textContent).not.toContain('Hỏi Ly');
    expect(complianceCard?.textContent).not.toContain('Hỏi Uy');
    expect(complianceCard?.textContent).not.toContain('Hỏi Dy');
    expect(complianceCard?.textContent).not.toContain('Hỏi My');
    expect(complianceCard?.textContent).not.toContain('Hỏi Ty');
    mockState.createHandler.mockClear();
    await act(async () => {
      clickNode(ownerContainer.querySelector('[data-testid="vy-starter-activate-weekly_compliance_and_contracts_check"]')!);
    });
    await flush();
    expect(mockState.createHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        starterKind: 'custom',
        scheduleKind: 'weekly',
        scheduleCron: '30 8 * * 1',
        timezone: 'Asia/Ho_Chi_Minh',
        coworkerPlan: [
          { stepKey: 'vy_tax_calendar', coworkerKey: 'gm', domainRead: 'finance_tax_calendar_readiness', actionKind: 'none' },
          { stepKey: 'vy_hr_pulse', coworkerKey: 'gm', domainRead: 'hr_operations_pulse', actionKind: 'none' },
          { stepKey: 'vy_sign_ops', coworkerKey: 'gm', domainRead: 'sign_ops_pulse', actionKind: 'none' },
        ],
      }),
    );
    expect(ownerContainer.querySelector('[data-testid="vy-starter-admin-only-weekly_compliance_and_contracts_check"]')).toBeNull();

    await domHarness.teardownScopedDom();

    // 2. Non-admin member sees unhired fallback note, ZERO /$slug/agents links, and cannot activate HR pulse starter.
    const memberContainer = await mountNode(
      <VyRoutinesPanel
        orgId="org-1"
        slug="test-org"
        canUseVy={true}
        canMutateRoutines={true}
        canManageCoworkers={false}
        coworkerNames={COWORKER_ROSTER}
        onBackToChat={vi.fn()}
        onInspectRoutineRun={vi.fn()}
      />,
    );

    expect(memberContainer.querySelector('[data-testid="vy-starter-unhired-note-weekly_pipeline_stale_deals"]')).not.toBeNull();
    expect(memberContainer.querySelector('[data-testid="vy-starter-activate-agents-weekly_pipeline_stale_deals"]')).toBeNull();
    expect(memberContainer.querySelector('[data-testid="vy-starter-admin-only-weekly_hr_operations_pulse"]')).not.toBeNull();
    expect(memberContainer.querySelector('[data-testid="vy-starter-activate-weekly_hr_operations_pulse"]')?.disabled).toBe(true);
    expect(memberContainer.querySelector('[data-testid="vy-starter-admin-only-morning_ops_executive_digest"]')).not.toBeNull();
    expect(memberContainer.querySelector('[data-testid="vy-starter-activate-morning_ops_executive_digest"]')?.disabled).toBe(true);
    expect(memberContainer.querySelector('[data-testid="vy-starter-admin-only-monthly_ops_close_pulse"]')).not.toBeNull();
    expect(memberContainer.querySelector('[data-testid="vy-starter-activate-monthly_ops_close_pulse"]')?.disabled).toBe(true);
    const complianceAdminNote = memberContainer.querySelector('[data-testid="vy-starter-admin-only-weekly_compliance_and_contracts_check"]');
    const complianceActivateBtn = memberContainer.querySelector('[data-testid="vy-starter-activate-weekly_compliance_and_contracts_check"]');
    expect(complianceAdminNote).not.toBeNull();
    expect(complianceAdminNote?.id).toBe('vy-starter-admin-only-weekly_compliance_and_contracts_check');
    expect(complianceActivateBtn?.disabled).toBe(true);
    expect(complianceActivateBtn?.getAttribute('aria-describedby')).toBe('vy-starter-admin-only-weekly_compliance_and_contracts_check');
  });

  it('expands recent routine run detail with summary, cost, and proposal deep links, and opens editor dialog', async () => {
    const run = makeRun();
    mockState.runs = [run];
    mockState.runDetail = {
      run,
      proposals: [
        {
          id: 'link-1',
          routineRunId: run.id,
          proposalId: '44444444-4444-4444-8444-444444444444',
          stepId: null,
          coworkerKey: 'finance',
          createdAt: '2026-12-28T01:00:10Z',
        },
      ],
    };

    const container = await mountNode(
      <VyRoutinesPanel
        orgId="org-1"
        slug="test-org"
        canUseVy={true}
        canMutateRoutines={true}
        canManageCoworkers={true}
        coworkerNames={COWORKER_ROSTER}
        onBackToChat={vi.fn()}
        onInspectRoutineRun={vi.fn()}
      />,
    );

    await act(async () => {
      clickNode(container.querySelector(`[data-testid="vy-routine-run-toggle-${run.id}"]`)!);
    });
    await flush();

    const detail = container.querySelector(`[data-testid="vy-routine-run-detail-${run.id}"]`);
    expect(detail?.textContent).toContain('Đã rà soát 12 hóa đơn quá hạn');
    expect(detail?.textContent).toContain('640 token');
    expect(
      container.querySelector('[data-testid="vy-routine-run-proposal-link-44444444-4444-4444-8444-444444444444"]')?.getAttribute('href'),
    ).toBe('/test-org/inbox/44444444-4444-4444-8444-444444444444');

    // Open Create Routine editor dialog and submit.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="vy-routines-create-button"]')!);
    });
    await flush();
    expect(container.querySelector('[data-testid="vy-routine-editor-dialog"]')).not.toBeNull();
    await act(async () => {
      typeInput(container.querySelector('[data-testid="vy-routine-editor-name"]')!, 'Lịch rà soát cuối tuần');
      typeInput(container.querySelector('[data-testid="vy-routine-editor-instruction"]')!, 'Tổng hợp công nợ và hợp đồng.');
    });
    const form = container.querySelector('[data-testid="vy-routine-editor-form"]')!;
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flush();
    expect(mockState.createHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Lịch rà soát cuối tuần',
        instruction: 'Tổng hợp công nợ và hợp đồng.',
      }),
    );
  });

  it('renders unmatched gm/finance_overview step in edit dialog and removes it when unchecked (#14387)', async () => {
    const digestRoutine = makeRoutine({
      id: 'r-digest-edit',
      name: 'Tổng hợp vận hành đầu ngày',
      starterKind: 'custom',
      scheduleKind: 'weekdays',
      scheduleCron: '0 8 * * 1-5',
      coworkerPlan: [
        { stepKey: 'vy_finance_overview', coworkerKey: 'gm', domainRead: 'finance_overview', actionKind: 'none' },
        { stepKey: 'vy_hr_pulse', coworkerKey: 'gm', domainRead: 'hr_operations_pulse', actionKind: 'none' },
        { stepKey: 'vy_sign_ops', coworkerKey: 'gm', domainRead: 'sign_ops_pulse', actionKind: 'none' },
      ],
    });
    mockState.routines = [digestRoutine];

    const container = await mountNode(
      <VyRoutinesPanel
        orgId="org-1"
        slug="test-org"
        currentUserId="user-owner-1"
        canUseVy={true}
        canMutateRoutines={true}
        canManageCoworkers={true}
        coworkerNames={COWORKER_ROSTER}
        onBackToChat={vi.fn()}
        onInspectRoutineRun={vi.fn()}
      />,
    );

    await act(async () => {
      clickNode(container.querySelector('[data-testid="vy-routine-edit-r-digest-edit"]')!);
    });
    await flush();

    const customRow = container.querySelector('[data-testid="vy-routine-editor-custom-step-vy_finance_overview"]');
    expect(customRow).not.toBeNull();
    const checkbox = customRow!.querySelector('button[role="checkbox"]') ?? customRow!.querySelector('input');
    expect(checkbox).not.toBeNull();

    await act(async () => {
      clickNode(checkbox!);
    });
    await flush();
    expect(container.querySelector('[data-testid="vy-routine-editor-custom-step-vy_finance_overview"]')).toBeNull();

    const form = container.querySelector('[data-testid="vy-routine-editor-form"]')!;
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flush();
    expect(mockState.updateHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        routineId: 'r-digest-edit',
        coworkerPlan: [
          { stepKey: 'vy_hr_pulse', coworkerKey: 'gm', domainRead: 'hr_operations_pulse', actionKind: 'none' },
          { stepKey: 'vy_sign_ops', coworkerKey: 'gm', domainRead: 'sign_ops_pulse', actionKind: 'none' },
        ],
      }),
    );
  });

  it('renders Vy -> Ly / Dy / Uy delegation hops, status pills, records/tokens, validated deep links, and owner-gated enable link in VyProgressTimeline & VyActivityDrawer', async () => {
    const steps: VyTimelineStep[] = [
      {
        id: 'step-ly',
        stepOrder: 1,
        kind: 'coworker_handoff',
        status: 'done',
        coworkerKey: 'finance',
        coworkerName: 'Ly',
        actorType: 'agent',
        summary: 'Ly đã kiểm tra công nợ quá hạn',
        occurredAt: '2026-12-28T01:00:05Z',
        source: 'step',
        delegatedFromCoworker: 'gm',
        delegatedToCoworker: 'finance',
        delegationStatus: 'waiting_approval',
        recordsReadCount: 12,
        tokenCost: 420,
        deepLink: '/finance/receivables',
      },
      {
        id: 'step-dy',
        stepOrder: 2,
        kind: 'coworker_handoff',
        status: 'needs_attention',
        coworkerKey: 'sales',
        coworkerName: 'Dy',
        actorType: 'agent',
        summary: 'Dy chưa bật - Vy tự tổng hợp số liệu cơ bản',
        occurredAt: '2026-12-28T01:00:08Z',
        source: 'step',
        delegatedFromCoworker: 'gm',
        delegatedToCoworker: 'sales',
        delegationStatus: 'skipped_unhired',
        recordsReadCount: 4,
        tokenCost: 0,
        deepLink: 'javascript:alert(1)',
      },
      {
        id: 'step-uy',
        stepOrder: 3,
        kind: 'coworker_handoff',
        status: 'active',
        coworkerKey: 'marketing',
        coworkerName: 'Uy',
        actorType: 'agent',
        summary: 'Uy đang kiểm tra tiến độ bài đăng',
        occurredAt: '2026-12-28T01:00:10Z',
        source: 'step',
        delegatedFromCoworker: 'gm',
        delegatedToCoworker: 'marketing',
        delegationStatus: 'running',
        recordsReadCount: 7,
        tokenCost: 180,
      },
    ];

    const cAdmin = await mountNode(
      <VyProgressTimeline steps={steps} slug="test-org" canManageCoworkers={true} coworkerNames={COWORKER_ROSTER} />,
    );

    const hops = Array.from(cAdmin.querySelectorAll('[data-testid="vy-timeline-delegation-hop"]')).map((n) => n.textContent);
    expect(hops).toEqual(['Vy -> Ly', 'Vy -> Dy', 'Vy -> Uy']);

    const statuses = Array.from(cAdmin.querySelectorAll('[data-testid="vy-timeline-delegation-status"]')).map(
      (n) => n.textContent,
    );
    expect(statuses).toEqual(['Chờ duyệt', 'Chưa bật đồng nghiệp', 'Đang chạy']);

    expect(cAdmin.textContent).toContain('12 bản ghi');
    expect(cAdmin.textContent).toContain('420 token');

    // Only safe in-app deep link is rendered; javascript: URL is dropped by safeTodayHref.
    const links = cAdmin.querySelectorAll('[data-testid="vy-timeline-step-link"]');
    expect(links.length).toBe(1);
    expect(links[0]?.getAttribute('href')).toBe('/test-org/finance/receivables');

    // Owner/admin sees /test-org/agents activation link on skipped_unhired step.
    expect(cAdmin.querySelector('[data-testid="vy-timeline-enable-coworker-link"]')?.getAttribute('href')).toBe(
      '/test-org/agents',
    );
    await domHarness.teardownScopedDom();

    // Member does NOT see /test-org/agents activation link.
    const cMember = await mountNode(
      <VyProgressTimeline steps={steps} slug="test-org" canManageCoworkers={false} coworkerNames={COWORKER_ROSTER} />,
    );
    expect(cMember.querySelector('[data-testid="vy-timeline-enable-coworker-link"]')).toBeNull();
    await domHarness.teardownScopedDom();

    // VyActivityDrawer for routine_run renders routine badge and routes vy_routine source record via onOpenRoutines.
    mockState.activityDetail = {
      subjectType: 'routine_run',
      subjectId: '22222222-2222-4222-8222-222222222222',
      title: 'Tổng hợp sáng & kiểm tra quá hạn',
      description: 'Đã tổng hợp 12 mục.',
      lifecycleStatus: 'ready_for_review',
      coworkerKey: 'gm',
      coworkerName: 'Vy',
      dueAt: null,
      createdAt: '2026-12-28T01:00:00Z',
      updatedAt: '2026-12-28T01:00:15Z',
      taskId: null,
      taskStatus: null,
      proposalId: null,
      linkedThreadId: null,
      deepLink: '/vy/routines/r-1?run=22222222-2222-4222-8222-222222222222',
      steps,
      embeddedProposal: null,
      externalMcpProposal: null,
      sourceRecords: [
        { id: 'r-1', label: 'Tổng hợp sáng & kiểm tra quá hạn', kind: 'vy_routine', href: '/vy/routines/r-1' },
      ],
    };
    const onOpenRoutines = vi.fn();
    const cDrawer = await mountNode(
      <VyActivityDrawer
        slug="test-org"
        gmName="Vy"
        selected={{ subjectType: 'routine_run', subjectId: '22222222-2222-4222-8222-222222222222' }}
        canUseVy={true}
        canOpenVyThread={false}
        canDecideExternalMcp={true}
        coworkerNames={COWORKER_ROSTER}
        onBack={vi.fn()}
        onOpenChatThread={vi.fn()}
        onReplyWithVy={vi.fn(async () => false)}
        onOpenRoutines={onOpenRoutines}
      />,
    );
    expect(cDrawer.querySelector('[data-testid="vy-activity-drawer-routine-badge"]')).not.toBeNull();
    expect(cDrawer.querySelector('[data-testid="vy-timeline-delegation-hop"]')?.textContent).toBe('Vy -> Ly');
    await act(async () => {
      clickNode(cDrawer.querySelector('[data-testid="vy-activity-source-routine"]')!);
    });
    expect(onOpenRoutines).toHaveBeenCalledWith('r-1');
  });

  it('wires Left Vy Sidebar "Lịch chạy định kỳ" in VyWorkspacePage without leaving /$slug/vy', async () => {
    mockState.routines = [makeRoutine({ id: 'r-1', status: 'active' })];
    const container = await mountNode(<VyWorkspacePage />);

    const shortcut = container.querySelector('[data-testid="vy-sidebar-shortcut-routines"]')!;
    expect(shortcut).not.toBeNull();
    expect(shortcut.textContent).toContain('Lịch chạy định kỳ');
    expect(container.querySelector('[data-testid="vy-sidebar-routines-badge"]')?.textContent?.trim()).toBe('1');
    expect(container.querySelector('[data-testid="vy-routines-panel"]')).toBeNull();

    // Clicking the sidebar shortcut opens VyRoutinesPanel in-place without unmounting CoworkerChatPanel.
    await act(async () => {
      clickNode(shortcut);
    });
    await flush();

    expect(container.querySelector('[data-testid="vy-routines-panel"]')).not.toBeNull();
    expect(shortcut.getAttribute('aria-current')).toBe('page');
    expect(container.querySelector('[data-testid="coworker-chat-panel"]')).not.toBeNull();

    // Clicking "Quay lại hội thoại" returns cleanly to the chat view.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="vy-routines-back-to-chat"]')!);
    });
    await flush();
    expect(container.querySelector('[data-testid="vy-routines-panel"]')).toBeNull();
  });

  it('parses natural-language Vietnamese routine into a preview card without auto-saving, supports cancel, and saves only on explicit "Lưu & Bật lịch"', async () => {
    const acceptancePrompt =
      'Mỗi sáng thứ Hai 8h, nhờ Ly rà công nợ quá hạn + Dy rà deal kẹt trên 7 ngày, tổng hợp bảng đề xuất cho anh duyệt';

    const container = await mountNode(
      <VyRoutinesPanel
        orgId="org-1"
        slug="test-org"
        currentUserId="user-owner-1"
        canUseVy={true}
        canMutateRoutines={true}
        canManageCoworkers={true}
        coworkerNames={COWORKER_ROSTER}
        onBackToChat={vi.fn()}
        onInspectRoutineRun={vi.fn()}
      />,
    );

    const promptInput = container.querySelector('[data-testid="vy-routine-draft-input"]')!;
    expect(promptInput).not.toBeNull();
    expect(container.querySelector('[data-testid="vy-routine-draft-preview"]')).toBeNull();

    // Type plain Vietnamese instruction and submit parse.
    await act(async () => {
      typeInput(promptInput, acceptancePrompt);
    });
    const draftForm = container.querySelector('[data-testid="vy-routine-draft-form"]')!;
    await act(async () => {
      draftForm.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flush();

    // Pure preview: draftParse called once, create NEVER called automatically!
    expect(mockState.draftParseHandler).toHaveBeenCalledWith({
      prompt: acceptancePrompt,
      timezone: 'Asia/Ho_Chi_Minh',
      locale: 'vi',
    });
    expect(mockState.createHandler).not.toHaveBeenCalled();

    const preview = container.querySelector('[data-testid="vy-routine-draft-preview"]');
    expect(preview).not.toBeNull();
    expect(preview?.getAttribute('data-draft-source')).toBe('ai');
    expect(container.querySelector('[data-testid="vy-routine-draft-schedule-summary"]')?.textContent).toContain(
      'Thứ Hai hàng tuần lúc 08:00 (Asia/Ho_Chi_Minh)',
    );
    expect(container.querySelector('[data-testid="vy-routine-draft-coworker-gm"]')?.textContent).toBe('Vy');
    expect(container.querySelector('[data-testid="vy-routine-draft-coworker-finance"]')?.textContent).toBe('Ly');
    expect(container.querySelector('[data-testid="vy-routine-draft-coworker-sales"]')?.textContent).toBe('Dy');
    expect(container.querySelector('[data-testid="vy-routine-draft-guardrails"]')?.textContent).toContain('R0/R1');
    expect(container.querySelector('[data-testid="vy-routine-draft-guardrails"]')?.textContent).toContain('R2/R3');

    // DESIGN.md 1.1: zero "Hỏi Ly/Dy/Uy" buttons anywhere in preview card.
    const previewText = preview?.textContent || '';
    expect(previewText).not.toContain('Hỏi Ly');
    expect(previewText).not.toContain('Hỏi Dy');
    expect(previewText).not.toContain('Hỏi Uy');

    // Clicking "Hủy" dismisses preview with zero create calls.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="vy-routine-draft-cancel"]')!);
    });
    await flush();
    expect(container.querySelector('[data-testid="vy-routine-draft-preview"]')).toBeNull();
    expect(mockState.createHandler).not.toHaveBeenCalled();

    // Re-parse in deterministic (AI off) mode, edit title, and click "Lưu & Bật lịch".
    mockState.draftParseHandler.mockResolvedValueOnce({
      title: 'Rà soát công nợ & deal kẹt định kỳ',
      description: 'Lịch phối hợp Vy + Ly + Dy, luôn chờ duyệt trước hành động R2/R3.',
      scheduleKind: 'weekly',
      cronExpr: '0 8 * * 1',
      scheduleSummary: 'Thứ Hai hàng tuần lúc 08:00 (Asia/Ho_Chi_Minh)',
      timezone: 'Asia/Ho_Chi_Minh',
      coworkers: ['gm', 'finance', 'sales'],
      coworkerPlan: [
        { stepKey: 'vy_today', coworkerKey: 'gm', domainRead: 'today_summary', actionKind: 'none' },
        { stepKey: 'ly_receivables', coworkerKey: 'finance', domainRead: 'finance_receivables', actionKind: 'review_task' },
        { stepKey: 'dy_sales', coworkerKey: 'sales', domainRead: 'crm_sales_week', actionKind: 'review_task' },
      ],
      goalPrompt: acceptancePrompt,
      approvalMode: 'safe_default',
      unhiredPolicy: 'deterministic_fallback',
      maxProposalsPerRun: 15,
      source: 'deterministic',
      aiState: 'off',
      tainted: true,
    });

    await act(async () => {
      draftForm.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flush();

    const detPreview = container.querySelector('[data-testid="vy-routine-draft-preview"]')!;
    expect(detPreview.getAttribute('data-draft-source')).toBe('deterministic');
    expect(container.querySelector('[data-testid="vy-routine-draft-source-badge"]')?.textContent).toContain('AI tắt');
    expect(mockState.createHandler).not.toHaveBeenCalled();

    const titleInput = container.querySelector('[data-testid="vy-routine-draft-title-input"]')!;
    await act(async () => {
      typeInput(titleInput, 'Rà soát đầu tuần cùng Ly và Dy');
    });

    const saveBtn = container.querySelector('[data-testid="vy-routine-draft-save"]')!;
    expect(saveBtn.textContent).toBe('Lưu & Bật lịch');
    await act(async () => {
      clickNode(saveBtn);
    });
    await flush();

    expect(mockState.createHandler).toHaveBeenCalledTimes(1);
    expect(mockState.createHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Rà soát đầu tuần cùng Ly và Dy',
        starterKind: 'custom',
        scheduleKind: 'weekly',
        scheduleCron: '0 8 * * 1',
        timezone: 'Asia/Ho_Chi_Minh',
        unhiredPolicy: 'deterministic_fallback',
      }),
    );
    expect(container.querySelector('[data-testid="vy-routine-draft-preview"]')).toBeNull();
  });
});
