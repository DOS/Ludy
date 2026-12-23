// SPDX-License-Identifier: AGPL-3.0-only
// Stage 41 S41-3 (#11946): Web Quick-Add + Magic Link, Missing-Docs Progress Badges,
// Peek Sheet Self-Onboarding Panel & Global Public Self-Onboarding Portal tests.
import { QueryClientProvider } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HR_PREBOARDING_GLOBAL_PRIVACY_NOTICE_VERSION,
  HR_PREBOARDING_PDPL_NOTICE_VERSION,
  HR_PREBOARDING_TOKEN_PATTERN,
  zHrPreboardingInviteDetail,
  zHrPreboardingInviteSummary,
  type HrActionFeedItem,
  type HrEmployee,
  type HrEmployeeList,
  type HrEmployeeSummary,
  type HrPreboardingInviteCreated,
  type HrPreboardingInviteDetail,
  type HrPreboardingInviteSummary,
  type HrPublicPreboardingView,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { hrWatchHref, hrWatchesToTasks } from '../src/lib/vy-hr-watches.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

// Prevent Chai inspectHTML from crashing on FakeDomNode (which uses childNodes without .children).
const CHAI_INSPECT = Symbol.for('chai/inspect');
if (!(CHAI_INSPECT in FakeDomNode.prototype)) {
  (FakeDomNode.prototype as unknown as Record<symbol, () => string>)[CHAI_INSPECT] = function (
    this: FakeDomNode,
  ) {
    const tag = this.tagName?.toLowerCase() || '#node';
    const tid = this.getAttribute('data-testid');
    return tid ? `<${tag} data-testid="${tid}">` : `<${tag}>`;
  };
}

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  orgLocalizationPack: 'vn' as 'vn' | 'global',
  orgCurrency: 'VND',
  employeesListCalls: [] as Array<HrEmployeeList | undefined>,
  employeesListRows: [] as HrEmployeeSummary[],
  addEmployeeImpl: vi.fn(),
  preboardingListRows: [] as HrPreboardingInviteSummary[],
  preboardingCreateImpl: vi.fn(),
  preboardingGetImpl: vi.fn(),
  preboardingRevokeImpl: vi.fn(),
  preboardingApproveImpl: vi.fn(),
  preboardingRejectImpl: vi.fn(),
  toastSpy: vi.fn(),
  routerResolvedListeners: new Set<() => void>(),
  routerReplaceCalls: [] as string[],
}));

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  useParams: () => ({ slug: 'demo-org' }),
  useRouter: () => ({
    subscribe: (eventType: string, fn: () => void) => {
      if (eventType === 'onResolved') testState.routerResolvedListeners.add(fn);
      return () => {
        testState.routerResolvedListeners.delete(fn);
      };
    },
    history: {
      push: vi.fn(),
      replace: (nextUrl: string) => {
        testState.routerReplaceCalls.push(nextUrl);
        // Simulate TanStack History updating window.location in a microtask, then firing onResolved.
        queueMicrotask(() => {
          const qIdx = nextUrl.indexOf('?');
          const hashIdx = nextUrl.indexOf('#');
          const loc = (globalThis as { location?: { pathname?: string; search?: string; hash?: string } }).location;
          if (loc) {
            loc.pathname = qIdx >= 0 ? nextUrl.slice(0, qIdx) : hashIdx >= 0 ? nextUrl.slice(0, hashIdx) : nextUrl;
            loc.search = qIdx >= 0 ? nextUrl.slice(qIdx, hashIdx >= 0 ? hashIdx : undefined) : '';
            loc.hash = hashIdx >= 0 ? nextUrl.slice(hashIdx) : '';
          }
          for (const listener of testState.routerResolvedListeners) listener();
        });
      },
    },
    state: { location: { pathname: '/demo-org/hr/employees' } },
  }),
  Link: ({ children, to, ...rest }: Record<string, unknown>) => (
    <a href={String(to ?? '')} {...rest}>
      {children as never}
    </a>
  ),
}));

vi.mock('@ludy/ui/components/tabs', async () => {
  const { createContext, createElement: h, useContext } = await import('react');
  const TabsCtx = createContext<{ value: string; onValueChange?: ((next: string) => void) | undefined }>({ value: '' });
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
    }) => h(TabsCtx.Provider, { value: { value, onValueChange } }, h('div', { 'data-slot': 'tabs', ...rest }, children)),
    TabsList: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
      h('div', { role: 'tablist', 'data-slot': 'tabs-list', ...rest }, children),
    TabsTrigger: ({ value, children, ...rest }: { value: string; children?: ReactNode; [k: string]: unknown }) => {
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
    TabsContent: ({ value, children, ...rest }: { value: string; children?: ReactNode; [k: string]: unknown }) => {
      const ctx = useContext(TabsCtx);
      return ctx.value === value ? h('div', { role: 'tabpanel', 'data-slot': 'tabs-content', ...rest }, children) : null;
    },
  };
});

vi.mock('../src/components/hr-action-feed-panel.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    HrActionFeedPanel: ({
      onDirectoryFilterSelect,
    }: {
      onDirectoryFilterSelect?: (filter: { missing?: 'payroll_blocking'; onboarding?: 'submitted' }) => void;
    }) =>
      h(
        'section',
        { 'data-testid': 'hr-action-feed-panel' },
        h(
          'button',
          {
            type: 'button',
            'data-testid': 'mock-feed-missing-payroll',
            onClick: () => onDirectoryFilterSelect?.({ missing: 'payroll_blocking' }),
          },
          'Missing payroll',
        ),
        h(
          'button',
          {
            type: 'button',
            'data-testid': 'mock-feed-pending-review',
            onClick: () => onDirectoryFilterSelect?.({ onboarding: 'submitted' }),
          },
          'Pending review',
        ),
      ),
  };
});
vi.mock('../src/components/hr-probation-panel.tsx', async () => {
  const { createElement: h } = await import('react');
  return { HrProbationPanel: ({ employeeId }: { employeeId: string }) => h('section', { 'data-testid': 'hr-probation-panel', 'data-emp-id': employeeId }) };
});
vi.mock('../src/components/hr-contract-renewal-drawer.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    HrContractRenewalDrawer: ({ open, employeeId }: { open: boolean; employeeId: string }) =>
      open ? h('section', { 'data-testid': 'hr-contract-renewal-drawer', 'data-emp-id': employeeId }) : null,
  };
});
vi.mock('../src/components/hr-probation-queue-panel.tsx', async () => {
  const { createElement: h } = await import('react');
  return { HrProbationQueuePanel: () => h('section', { 'data-testid': 'hr-probation-queue-panel' }) };
});
vi.mock('../src/components/hr-contract-lifecycle-panel.tsx', async () => {
  const { createElement: h } = await import('react');
  return { HrContractLifecyclePanel: () => h('section', { 'data-testid': 'hr-contract-lifecycle-panel' }) };
});
vi.mock('../src/components/hr/HrContractConversionHubPanel.tsx', async () => {
  const { createElement: h } = await import('react');
  return { HrContractConversionHubPanel: () => h('section', { 'data-testid': 'hr-contract-conversion-hub-panel' }) };
});
vi.mock('../src/components/hr/HrOffboardingPackCard.tsx', async () => {
  const { createElement: h } = await import('react');
  return { HrOffboardingPackCard: () => h('section', { 'data-testid': 'hr-offboarding-pack-card' }) };
});
vi.mock('../src/components/hr/HrOffboardingHubPanel.tsx', async () => {
  const { createElement: h } = await import('react');
  return { HrOffboardingHubPanel: () => h('section', { 'data-testid': 'hr-offboarding-hub-panel' }) };
});
vi.mock('../src/components/hr-team-directory-panel.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    HrTeamDirectoryWorkspace: () => h('section', { 'data-testid': 'hr-team-directory-panel' }),
    HrTeammateOverlapAlert: () => null,
  };
});
vi.mock('../src/components/hr-employee-documents-panels.tsx', async () => {
  const { createElement: h } = await import('react');
  return { HrEmployeeDocumentsWorkspace: () => h('section'), HrEmployeeDocumentsPanel: () => h('section', { 'data-testid': 'hr-documents-panel' }) };
});
vi.mock('../src/components/hr-certificates-panels.tsx', async () => {
  const { createElement: h } = await import('react');
  return { HrCertificatesWorkspace: () => h('section'), HrEmployeeCertificatesPanel: () => h('section', { 'data-testid': 'hr-certificates-panel' }) };
});
vi.mock('../src/components/hr-stage6c-panels.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    HrAddendumPanel: ({ employee }: { employee: HrEmployee }) => h('section', { 'data-testid': 'hr-addendum-panel', 'data-emp-id': employee.id }),
    HrAssetsLedgerPanel: () => h('section'),
    HrAssetsPanel: ({ employeeId }: { employeeId: string }) => h('section', { 'data-testid': 'hr-assets-panel', 'data-emp-id': employeeId }),
    HrCareerTimelinePanel: () => h('section', { 'data-testid': 'hr-timeline-panel' }),
    countUnreturnedAssets: () => 0,
  };
});
vi.mock('../src/components/hr-recognition-discipline-panels.tsx', async () => {
  const { createElement: h } = await import('react');
  return { HrRecognitionDisciplineWorkspace: () => h('section'), HrEmployeeRecognitionDisciplinePanel: () => null };
});
vi.mock('../src/components/hr-appraisal-panels.tsx', async () => {
  const { createElement: h } = await import('react');
  return { HrAppraisalCyclesPanel: () => h('section'), HrEmployeeAppraisalPanel: () => null };
});
vi.mock('../src/components/hr-okr-panel.tsx', async () => {
  const { createElement: h } = await import('react');
  return { HrOkrPanel: () => h('section') };
});
vi.mock('../src/components/hr-stage8d-panels.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    HrOffboardingPanel: ({ employeeId }: { employeeId: string }) => h('section', { 'data-testid': 'hr-offboarding-panel', 'data-emp-id': employeeId }),
    HrOneOnOnePanel: () => h('section'),
    HrPulseAdminPanel: () => h('section'),
  };
});
vi.mock('../src/components/hr-leave-panel.tsx', async () => {
  const { createElement: h } = await import('react');
  return { LeaveBalancePanel: ({ employeeId }: { employeeId: string }) => h('section', { 'data-testid': 'hr-leave-panel', 'data-emp-id': employeeId }) };
});
vi.mock('../src/components/hr-severance-panel.tsx', async () => {
  const { createElement: h } = await import('react');
  return { SeveranceCalculatorPanel: ({ employeeId }: { employeeId: string }) => h('section', { 'data-testid': 'hr-severance-panel', 'data-emp-id': employeeId }) };
});
vi.mock('../src/components/hr-record-minutes-panel.tsx', async () => {
  const { createElement: h } = await import('react');
  return { HrRecordMinutesPanel: () => h('section', { 'data-testid': 'hr-record-minutes-panel' }) };
});
vi.mock('../src/components/hr-chat-settings-panel.tsx', async () => {
  const { createElement: h } = await import('react');
  return { HrChatSettingsPanel: () => h('section') };
});
vi.mock('../src/components/hr-stage5b-queues.tsx', async () => {
  const { createElement: h } = await import('react');
  return { HrOnboardingReviewQueue: () => h('section'), HrOvertimeReviewQueue: () => h('section') };
});
vi.mock('../src/components/hr-dependents-cards.tsx', async () => {
  const { createElement: h } = await import('react');
  return { DependentRequestQueue: () => h('section'), childAge18Status: () => null };
});
vi.mock('../src/components/hr-stage6b-cards.tsx', async () => {
  const { createElement: h } = await import('react');
  return { HrStage6bApprovalQueues: () => h('section') };
});
vi.mock('../src/components/hr-stage11c-cards.tsx', async () => {
  const { createElement: h } = await import('react');
  return { HrStage11cAdminQueues: () => h('section') };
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
        onClick: () => onCheckedChange?.(!checked),
        ...rest,
      }),
  };
});

vi.mock('@ludy/ui/components/sheet', async () => {
  const { createElement: h } = await import('react');
  return {
    Sheet: ({ open = false, children }: { open?: boolean; children?: ReactNode }) =>
      open ? h('div', { 'data-slot': 'sheet' }, children) : null,
    SheetContent: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
      h('section', { role: 'dialog', 'data-slot': 'sheet-content', ...rest }, children),
    SheetHeader: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('div', rest, children),
    SheetTitle: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('h2', rest, children),
    SheetDescription: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('p', rest, children),
    SheetBody: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('div', rest, children),
    SheetFooter: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('div', rest, children),
  };
});

vi.mock('../src/components/two-factor.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    StepUpPrompt: ({ onVerified, onCancel }: { onVerified: () => void; onCancel: () => void }) =>
      h(
        'div',
        { 'data-testid': 'mock-stepup-prompt' },
        h('button', { type: 'button', 'data-testid': 'mock-stepup-verify', onClick: onVerified }, 'Verify MFA'),
        h('button', { type: 'button', 'data-testid': 'mock-stepup-cancel', onClick: onCancel }, 'Cancel'),
      ),
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['hr', 'finance'], aiEnabled: false }),
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['hr', 'finance'],
}));

vi.mock('../src/lib/toast.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/toast.ts')>();
  return {
    ...actual,
    toast: (...args: Parameters<typeof actual.toast>) => {
      testState.toastSpy(...args);
      return actual.toast(...args);
    },
  };
});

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
            const queryKey = opts?.input !== undefined ? [...path, opts.input] : path;
            if (joined === 'org.get') {
              return {
                queryKey,
                queryFn: async () => ({
                  id: '00000000-0000-7000-8000-000000004100',
                  slug: 'demo-org',
                  name: 'Demo Co',
                  role: 'owner',
                  localizationPack: testState.orgLocalizationPack,
                  baseCurrency: testState.orgCurrency,
                  currency: testState.orgCurrency,
                  members: [],
                }),
              };
            }
            if (joined === 'me.get') {
              return { queryKey, queryFn: async () => ({ userId: '00000000-0000-7000-8000-000000004101' }) };
            }
            if (joined === 'legalEntities.list') {
              return {
                queryKey,
                queryFn: async () => [
                  {
                    id: '00000000-0000-7000-8000-000000004102',
                    name: 'Demo LLC',
                    taxCode: null,
                    isDefault: true,
                  },
                ],
              };
            }
            if (joined === 'hr.departments.list') {
              return { queryKey, queryFn: async () => [] };
            }
            if (joined === 'hr.payroll.employees.linkSummary') {
              return { queryKey, queryFn: async () => ({ totalCount: testState.employeesListRows.length, linkedUserIds: [] }) };
            }
            if (joined === 'hr.payroll.employees.list') {
              return {
                queryKey,
                queryFn: async () => {
                  testState.employeesListCalls.push(opts?.input as HrEmployeeList | undefined);
                  return testState.employeesListRows;
                },
              };
            }
            if (joined === 'hr.preboarding.list') {
              return { queryKey, queryFn: async () => testState.preboardingListRows };
            }
            if (joined === 'org.apps') {
              return { queryKey, queryFn: async () => ({ apps: [] }) };
            }
            if (joined === 'hr.probation.preview') {
              return { queryKey, queryFn: async () => null };
            }
            if (joined === 'hr.today.actionFeed') {
              return {
                queryKey,
                queryFn: async () => ({
                  todayVn: '2026-12-23',
                  bucketCounts: { total: 0, overdue: 0, within_7d: 0, days_8_15: 0, days_16_30: 0, attention: 0 },
                  items: [],
                  weeklyBrief: { totalCount: 0, overdueCount: 0, within7dCount: 0, bullets: [] },
                }),
              };
            }
            if (joined === 'hr.preboarding.get') {
              return {
                queryKey,
                queryFn: async () => testState.preboardingGetImpl(opts?.input),
              };
            }
            return { queryKey, queryFn: async () => [] };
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
          employees: {
            add: (input: unknown) => testState.addEmployeeImpl(input),
          },
        },
        preboarding: {
          create: (input: unknown) => testState.preboardingCreateImpl(input),
          revoke: (input: unknown) => testState.preboardingRevokeImpl(input),
          approve: (input: unknown) => testState.preboardingApproveImpl(input),
          reject: (input: unknown) => testState.preboardingRejectImpl(input),
        },
      },
      auth: {
        twoFactorVerify: vi.fn().mockResolvedValue({ ok: true }),
      },
    },
    queryClient: testState.queryClient,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: (e: unknown) =>
      Boolean(e && typeof e === 'object' && 'code' in e && (e as { code?: string }).code === 'STEP_UP_REQUIRED'),
  };
});

// Bootstrap scoped DOM once before importing react-dom/client so React 19 binds FakeDomNode cleanly.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  AddForm,
  HrEmployeesPage,
  globalTaxCodeOk,
  readInitialMissingFilter,
  readInitialOnboardingFilter,
} = await import('../src/routes/hr-employees.tsx');
const {
  EditForm,
  blankEditDraft,
  buildEditPayload,
  globalBankCodeOk,
} = await import('../src/components/hr/hr-employee-peek-sheet.tsx');
const { HrEmployeeSelfOnboardingPanel } = await import('../src/components/hr/hr-employee-self-onboarding-panel.tsx');
const { PreboardingPublicPage } = await import('../src/routes/preboarding-public.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setInputValue(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') {
    node.type = 'text';
  }
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 60): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function extractPlaceholders(value: string): string[] {
  return [...value.matchAll(/\{[a-zA-Z0-9_]+\}/g)].map((m) => m[0]).sort();
}

function assertI18nParity(enObj: Record<string, unknown>, viObj: Record<string, unknown>, prefix: string): void {
  const enKeys = Object.keys(enObj).sort();
  const viKeys = Object.keys(viObj).sort();
  expect(viKeys, `key mismatch under ${prefix}`).toEqual(enKeys);
  for (const key of enKeys) {
    const enVal = enObj[key];
    const viVal = viObj[key];
    if (typeof enVal === 'string' && typeof viVal === 'string') {
      expect(extractPlaceholders(viVal), `placeholder mismatch at ${prefix}.${key}`).toEqual(
        extractPlaceholders(enVal),
      );
      expect(enVal, `em/en dash in en.${prefix}.${key}`).not.toMatch(/[\u2013\u2014]/);
      expect(viVal, `em/en dash in vi.${prefix}.${key}`).not.toMatch(/[\u2013\u2014]/);
    } else if (enVal && typeof enVal === 'object' && viVal && typeof viVal === 'object') {
      assertI18nParity(
        enVal as Record<string, unknown>,
        viVal as Record<string, unknown>,
        `${prefix}.${key}`,
      );
    }
  }
}

const EMP_1_ID = '00000000-0000-7000-8000-000000004111';
const EMP_2_ID = '00000000-0000-7000-8000-000000004112';
const INVITE_PENDING_ID = '00000000-0000-7000-8000-000000004121';
const INVITE_SUBMITTED_ID = '00000000-0000-7000-8000-000000004122';
const VALID_TOKEN = 'stage41_self_onboarding_token_1234567890abc';

const makeEmployeeSummary = (over: Partial<HrEmployeeSummary> = {}): HrEmployeeSummary => ({
  id: EMP_1_ID,
  legalEntityId: '00000000-0000-7000-8000-000000004102',
  displayName: 'Alex Rivera',
  departmentId: null,
  departmentName: 'Engineering',
  jobTitle: 'Staff Engineer',
  linkedUserId: null,
  linkedMemberName: null,
  status: 'active',
  endedOn: null,
  isForeign: false,
  workPermitExempt: false,
  workPermitExpiresOn: null,
  hasWorkPermitNumber: false,
  current: {
    id: '00000000-0000-7000-8000-000000004199',
    effectiveFrom: '2026-01-01',
    contractType: 'indefinite',
    region: 'I',
    baseWage: '5000.00',
    payFunction: 'admin',
    payBasis: 'monthly',
    hourlyRate: null,
    pieceRate: null,
    scheduledHoursPerDay: null,
    taxResident: true,
    contractForm: null,
    termMonths: null,
    contractEndOn: null,
    fixedTermSequence: null,
    probationRoleTier: null,
    probationEndOn: null,
    probationWage: null,
  },
  hasIdentityNumber: false,
  hasAccountNumber: false,
  contractAlerts: [],
  completenessDone: 4,
  completenessTotal: 6,
  payrollBlockingMissing: ['nationalId', 'bankPayout'],
  profileDocsMissing: ['emergencyContact'],
  latestSelfOnboardingStatus: 'submitted',
  latestSelfOnboardingInviteId: INVITE_SUBMITTED_ID,
  ...over,
});

describe('HR Stage 41 S41-3: Quick-Add + Magic Link, Missing-Docs Badges, Peek Panel & Global Portal (#11946)', () => {
  let dom: ReturnType<typeof createScopedDomHarness> | null = null;
  let root: ReturnType<typeof createRoot> | null = null;
  const originalFetch = globalThis.fetch;
  let savedGlobals: Array<{ target: object; key: string; desc: PropertyDescriptor | undefined }> = [];

  function stubProperty(target: object, key: string, value: unknown): void {
    savedGlobals.push({ target, key, desc: Object.getOwnPropertyDescriptor(target, key) });
    Object.defineProperty(target, key, { value, configurable: true, writable: true });
  }

  beforeEach(() => {
    setActiveLocale('en');
    testState.queryClient.clear();
    testState.orgLocalizationPack = 'vn';
    testState.orgCurrency = 'VND';
    testState.employeesListCalls = [];
    testState.employeesListRows = [makeEmployeeSummary()];
    testState.addEmployeeImpl.mockReset();
    testState.preboardingListRows = [];
    testState.preboardingCreateImpl.mockReset();
    testState.preboardingGetImpl.mockReset();
    testState.preboardingRevokeImpl.mockReset();
    testState.preboardingApproveImpl.mockReset();
    testState.preboardingRejectImpl.mockReset();
    testState.toastSpy.mockReset();
    testState.routerReplaceCalls = [];
    testState.routerResolvedListeners.clear();
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
      dom?.setMountedRoot(null);
    }
    if (dom) {
      await dom.teardownScopedDom();
      dom = null;
    }
    for (let i = savedGlobals.length - 1; i >= 0; i -= 1) {
      const entry = savedGlobals[i]!;
      if (entry.desc) Object.defineProperty(entry.target, entry.key, entry.desc);
      else delete (entry.target as Record<string, unknown>)[entry.key];
    }
    savedGlobals = [];
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  function mount(ui: ReactNode, opts?: { location?: { pathname: string; search: string; hash: string; origin: string }; history?: { replaceState: ReturnType<typeof vi.fn> } }) {
    dom = createScopedDomHarness();
    const body = dom.installScopedDom();
    const doc = globalThis.document as unknown as Record<string, unknown>;
    doc.oninput = null;
    doc.onchange = null;
    doc.querySelector = (selector: string) => body.querySelector(selector);
    doc.querySelectorAll = (selector: string) => body.querySelectorAll(selector);
    if (opts?.location) stubProperty(globalThis, 'location', opts.location);
    if (opts?.history) stubProperty(globalThis, 'history', opts.history);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);
    act(() => {
      root?.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>{ui}</I18nProvider>
        </QueryClientProvider>,
      );
    });
    return container;
  }

  it('Quick-Add auto-hides VN region/BHXH/OCR on Global orgs and validates Global tax & SWIFT/routing codes', () => {
    expect(globalTaxCodeOk('')).toBe(true);
    expect(globalTaxCodeOk('US-TIN-9910')).toBe(true);
    expect(globalTaxCodeOk('AB')).toBe(false);
    expect(globalBankCodeOk('')).toBe(true);
    expect(globalBankCodeOk('chasus33')).toBe(true);
    expect(globalBankCodeOk('A')).toBe(false);
    expect(globalBankCodeOk('TOO-LONG-CODE-99')).toBe(false);

    const globalHtml = renderToStaticMarkup(
      <QueryClientProvider client={testState.queryClient}>
        <I18nProvider>
          <AddForm isGlobalOrg={true} onClose={() => undefined} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(globalHtml).not.toContain('id="hr-add-region"');
    expect(globalHtml).not.toContain('id="hr-add-insurance"');
    expect(globalHtml).toContain('data-testid="hr-add-global-bank-code"');
    expect(globalHtml).toContain('data-testid="hr-employee-save-and-link"');
    expect(globalHtml).toContain('data-testid="hr-employee-save"');

    const vnHtml = renderToStaticMarkup(
      <QueryClientProvider client={testState.queryClient}>
        <I18nProvider>
          <AddForm isGlobalOrg={false} onClose={() => undefined} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(vnHtml).toContain('id="hr-add-region"');
    expect(vnHtml).toContain('id="hr-add-insurance"');
    expect(vnHtml).toContain('id="hr-add-bank"');
    expect(vnHtml).not.toContain('data-testid="hr-add-global-bank-code"');

    // Global EditForm keeps routing/SWIFT input + clear stored checkbox when employee has a stored bankCode.
    const editHtml = renderToStaticMarkup(
      <QueryClientProvider client={testState.queryClient}>
        <I18nProvider>
          <EditForm
            isGlobalOrg={true}
            employee={{
              status: 'active',
              legalEntityId: '00000000-0000-7000-8000-000000004102',
              displayName: 'Alex Rivera',
              departmentId: null,
              jobTitle: 'Engineer',
              address: null,
              hasIdentityNumber: true,
              hasAccountNumber: true,
              bankCode: 'CHASUS33',
              birthDate: null,
              taxCode: null,
              insuranceNumber: null,
              isForeign: false,
              workPermitExempt: false,
              workPermitExpiresOn: null,
              hasWorkPermitNumber: false,
            }}
            departments={[]}
            draft={{ ...blankEditDraft(), account: 'US99887766', bank: 'bofaus3n' }}
            onChange={() => undefined}
            pending={false}
            onSubmit={() => undefined}
            onCancel={() => undefined}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(editHtml).toContain('data-testid="hr-edit-global-bank-code"');
    expect(editHtml).toContain('data-testid="hr-edit-clear-bank"');
    expect(buildEditPayload(EMP_1_ID, { ...blankEditDraft(), account: 'US99887766', bank: 'bofaus3n' })).toMatchObject({
      accountNumber: 'US99887766',
      bankCode: 'BOFAUS3N',
    });
    expect(
      buildEditPayload(EMP_1_ID, {
        ...blankEditDraft(),
        account: 'US99887766',
        clear: { ...blankEditDraft().clear, bank: true },
      }),
    ).toMatchObject({
      accountNumber: 'US99887766',
      bankCode: null,
    });
  });

  it('Quick-Add Save & generate self-onboarding link creates employee + link, retries without duplicating employee, and never writes token to storage', async () => {
    const localSetSpy = vi.fn();
    const sessionSetSpy = vi.fn();
    const clipboardWriteSpy = vi.fn().mockResolvedValue(undefined);
    const createdLink: HrPreboardingInviteCreated = {
      inviteId: INVITE_PENDING_ID,
      token: VALID_TOKEN,
      path: `/-/preboard#${VALID_TOKEN}`,
      expiresAt: '2026-12-30T10:00:00.000Z',
      status: 'pending',
    };
    testState.addEmployeeImpl.mockResolvedValue({ employeeId: EMP_1_ID });
    testState.preboardingCreateImpl
      .mockRejectedValueOnce(new Error('temporary link failure'))
      .mockResolvedValueOnce(createdLink);

    const onSaved = vi.fn();
    const container = mount(<AddForm isGlobalOrg={true} orgSlug="demo-org" onClose={() => undefined} onSaved={onSaved} />, {
      location: {
        pathname: '/demo-org/hr/employees',
        search: '',
        hash: '',
        origin: 'https://app.ludy.so',
      },
    });
    stubProperty(globalThis, 'localStorage', { setItem: localSetSpy, getItem: vi.fn(), removeItem: vi.fn() });
    stubProperty(globalThis, 'sessionStorage', { setItem: sessionSetSpy, getItem: vi.fn(), removeItem: vi.fn() });
    stubProperty(globalThis.navigator, 'clipboard', { writeText: clipboardWriteSpy });

    const nameInput = container.querySelector('#hr-add-name')!;
    const wageInput = container.querySelector('#hr-add-wage')!;
    await act(async () => {
      setInputValue(nameInput, 'Jordan Kim');
      setInputValue(wageInput, '4500');
    });

    const saveAndLinkBtn = container.querySelector('[data-testid="hr-employee-save-and-link"]')!;
    await act(async () => {
      clickNode(saveAndLinkBtn);
    });

    await waitUntil(
      () => container.querySelector('[data-testid="hr-quick-add-link-retry-card"]') !== null,
      'retry card shown when link generation fails',
    );
    expect(testState.addEmployeeImpl).toHaveBeenCalledTimes(1);
    expect(testState.preboardingCreateImpl).toHaveBeenCalledTimes(1);
    expect(testState.preboardingCreateImpl).toHaveBeenCalledWith({
      employeeId: EMP_1_ID,
      inviteKind: 'employee_self_onboarding',
    });

    // Retry must reuse retained employeeId and NEVER call employees.add a second time.
    const retryBtn = container.querySelector('[data-testid="hr-quick-add-link-retry"]')!;
    await act(async () => {
      clickNode(retryBtn);
    });

    await waitUntil(
      () => container.querySelector('[data-testid="hr-quick-add-link-card"]') !== null,
      'one-time link card rendered after retry',
    );
    expect(testState.addEmployeeImpl).toHaveBeenCalledTimes(1);
    expect(testState.preboardingCreateImpl).toHaveBeenCalledTimes(2);
    expect(testState.preboardingCreateImpl).toHaveBeenLastCalledWith({
      employeeId: EMP_1_ID,
      inviteKind: 'employee_self_onboarding',
    });

    const urlNode = container.querySelector('[data-testid="hr-quick-add-link-url"]')!;
    expect(urlNode.textContent).toContain(`/-/preboard#${VALID_TOKEN}`);
    expect(container.querySelector('[data-testid="hr-quick-add-link-expiry"]')).not.toBeNull();

    const copyBtn = container.querySelector('[data-testid="hr-quick-add-link-copy"]')!;
    await act(async () => {
      clickNode(copyBtn);
    });
    expect(clipboardWriteSpy).toHaveBeenCalledTimes(1);
    expect(clipboardWriteSpy.mock.calls[0]?.[0]).toContain(`/-/preboard#${VALID_TOKEN}`);
    expect(localSetSpy).not.toHaveBeenCalled();
    expect(sessionSetSpy).not.toHaveBeenCalled();

    const doneBtn = container.querySelector('[data-testid="hr-quick-add-link-done"]')!;
    await act(async () => {
      clickNode(doneBtn);
    });
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it('Employee Directory renders progress badges, payroll blocker, pending review, filter chips, and hydrates URL query params', async () => {
    expect(readInitialMissingFilter('?missing=payroll_blocking')).toBe('payroll_blocking');
    expect(readInitialMissingFilter('?missing=docs')).toBe('docs');
    expect(readInitialMissingFilter('?missing=complete')).toBe('complete');
    expect(readInitialMissingFilter('?missing=unknown')).toBe('');
    expect(readInitialOnboardingFilter('?onboarding=submitted')).toBe('submitted');
    expect(readInitialOnboardingFilter('?onboarding=pending')).toBe('pending');
    expect(readInitialOnboardingFilter('?onboarding=other')).toBe('');

    const container = mount(<HrEmployeesPage />, {
      location: {
        pathname: '/demo-org/hr/employees',
        search: '?missing=payroll_blocking',
        hash: '',
        origin: 'https://app.ludy.so',
      },
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-employee-completeness-badge"]') !== null,
      'employee row with completeness badges rendered',
    );
    await waitUntil(
      () => testState.employeesListCalls.some((c) => c?.missing === 'payroll_blocking'),
      'initial ?missing=payroll_blocking hydrated from URL',
    );

    expect(container.querySelector('[data-testid="hr-employee-completeness-badge"]')?.textContent).toBe('4/6');
    expect(container.querySelector('[data-testid="hr-employee-payroll-blocker-badge"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="hr-employee-pending-review-badge"]')).not.toBeNull();

    expect(container.querySelector('[data-testid="hr-filter-chip-all"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="hr-filter-chip-payroll-blocking"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="hr-filter-chip-docs"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="hr-filter-chip-submitted"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="hr-filter-chip-complete"]')).not.toBeNull();

    // Choosing another filter chip after a deep link strips URL params via deferred history.replace
    // and must NOT bounce back to "All".
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-filter-chip-docs"]')!);
      await Promise.resolve();
    });
    await waitUntil(
      () => testState.employeesListCalls.some((c) => c?.missing === 'docs'),
      'docs filter passed to hr.payroll.employee.list without resetting to All',
    );
    expect(container.querySelector('[data-testid="hr-filter-chip-docs"]')?.getAttribute('aria-pressed')).toBe('true');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-filter-chip-submitted"]')!);
      await Promise.resolve();
    });
    await waitUntil(
      () => testState.employeesListCalls.some((c) => c?.onboarding === 'submitted'),
      'submitted filter passed to hr.payroll.employee.list',
    );
    expect(container.querySelector('[data-testid="hr-filter-chip-submitted"]')?.getAttribute('aria-pressed')).toBe('true');

    // Action feed callback resets focusFilter to '' (never sends invalid focus) and applies requested filter.
    // Clear the ONCE (staleTime: Infinity) list cache so switching back to previously visited filters executes queryFn.
    testState.employeesListCalls = [];
    testState.queryClient.removeQueries({ queryKey: ['hr', 'payroll', 'employees', 'list'] });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="mock-feed-missing-payroll"]')!);
      await Promise.resolve();
    });
    await waitUntil(
      () => testState.employeesListCalls.some((c) => c?.missing === 'payroll_blocking'),
      'action feed missing_payroll filter applied',
    );
    expect(container.querySelector('[data-testid="hr-filter-chip-payroll-blocking"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(testState.employeesListCalls.at(-1)).toMatchObject({ missing: 'payroll_blocking' });
    expect(testState.employeesListCalls.at(-1)?.focus).toBeUndefined();

    testState.employeesListCalls = [];
    testState.queryClient.removeQueries({ queryKey: ['hr', 'payroll', 'employees', 'list'] });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="mock-feed-pending-review"]')!);
      await Promise.resolve();
    });
    await waitUntil(
      () => testState.employeesListCalls.some((c) => c?.onboarding === 'submitted'),
      'action feed pending_review filter applied',
    );
    expect(container.querySelector('[data-testid="hr-filter-chip-submitted"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(testState.employeesListCalls.at(-1)).toMatchObject({ onboarding: 'submitted' });
    expect(testState.employeesListCalls.at(-1)?.focus).toBeUndefined();
  });

  it('VyTasksRail watch helpers map Stage 41 watches to pre-filtered directory links', () => {
    const missingItem: HrActionFeedItem = {
      id: 'hr-onboarding-missing-payroll-fields',
      category: 'onboarding_missing_payroll_fields',
      bucket: 'within_7d',
      severity: 'critical',
      count: 3,
      dueDate: null,
      daysRemaining: null,
      href: '/hr/employees?missing=payroll_blocking',
    };
    const pendingItem: HrActionFeedItem = {
      id: 'hr-self-onboarding-pending-review',
      category: 'self_onboarding_pending_review',
      bucket: 'attention',
      severity: 'warn',
      count: 2,
      dueDate: null,
      daysRemaining: null,
      href: '/hr/employees?onboarding=submitted',
    };
    expect(hrWatchHref(missingItem)).toBe('/hr/employees?missing=payroll_blocking');
    expect(hrWatchHref(pendingItem)).toBe('/hr/employees?onboarding=submitted');
    expect(hrWatchHref({ href: '/hr/employees', category: 'onboarding_missing_payroll_fields' })).toBe(
      '/hr/employees?missing=payroll_blocking',
    );
    expect(hrWatchHref({ href: '/hr/employees', category: 'self_onboarding_pending_review' })).toBe(
      '/hr/employees?onboarding=submitted',
    );

    const tasks = hrWatchesToTasks([missingItem, pendingItem], {
      title: (id) => id,
      count: (n) => `${n} items`,
      due: (d) => d,
      noDue: 'Now',
      sourceType: 'HR',
      openStep: 'Open',
      ownerName: 'Ly',
    });
    expect(tasks.map((task) => ({ href: task.href, status: task.status }))).toEqual([
      { href: '/hr/employees?missing=payroll_blocking', status: 'needsInput' },
      { href: '/hr/employees?onboarding=submitted', status: 'readyForReview' },
    ]);
  });

  it('Peek Sheet Self-Onboarding panel handles generate, revoke, Global masked badges, 5-min MFA step-up reveal, approve, reject, and clears state on switch', async () => {
    expect(VALID_TOKEN).toMatch(HR_PREBOARDING_TOKEN_PATTERN);
    const submittedInvite: HrPreboardingInviteSummary = zHrPreboardingInviteSummary.parse({
      id: INVITE_SUBMITTED_ID,
      legalEntityId: '00000000-0000-7000-8000-000000004102',
      candidateId: null,
      jobOfferId: null,
      employeeId: EMP_1_ID,
      status: 'submitted',
      inviteKind: 'employee_self_onboarding',
      requestedFields: null,
      displayName: 'Alex Rivera',
      email: 'alex@example.com',
      phone: '+1 555-0101',
      jobTitle: 'Staff Engineer',
      expectedStartDate: null,
      welcomeNote: null,
      bankCode: null,
      bankName: 'Mercury Bank',
      bankRoutingCode: '021000021',
      hasEmergencyContact: true,
      hasNationalId: true,
      hasTaxCode: true,
      hasInsuranceNumber: true,
      hasBankAccount: true,
      dependentsCount: 0,
      pdplConsentAt: '2026-12-23T09:00:00.000Z',
      pdplNoticeVersion: HR_PREBOARDING_GLOBAL_PRIVACY_NOTICE_VERSION,
      expiresAt: '2026-12-30T10:00:00.000Z',
      submittedAt: '2026-12-23T09:00:00.000Z',
      reviewedAt: null,
      createdAt: '2026-12-22T09:00:00.000Z',
    });
    const pendingInvite: HrPreboardingInviteSummary = zHrPreboardingInviteSummary.parse({
      ...submittedInvite,
      id: INVITE_PENDING_ID,
      status: 'pending',
      submittedAt: null,
      pdplConsentAt: null,
      pdplNoticeVersion: null,
      bankName: null,
      bankRoutingCode: null,
      hasNationalId: false,
      hasTaxCode: false,
      hasInsuranceNumber: false,
      hasBankAccount: false,
      hasEmergencyContact: false,
    });
    const revealedDetail: HrPreboardingInviteDetail = zHrPreboardingInviteDetail.parse({
      ...submittedInvite,
      address: '100 Market St, San Francisco, CA',
      emergencyContact: 'Sam Rivera +1 555-0199',
      birthDate: '1992-05-10',
      nationalId: 'P98765432',
      taxCode: 'US-TIN-8899',
      insuranceNumber: '7901234568',
      bankAccount: 'US1234567890',
      dependents: [],
    });
    testState.preboardingListRows = [submittedInvite, pendingInvite];
    testState.preboardingCreateImpl.mockResolvedValue({
      inviteId: '00000000-0000-7000-8000-000000004123',
      token: VALID_TOKEN,
      path: `/-/preboard#${VALID_TOKEN}`,
      expiresAt: '2026-12-30T10:00:00.000Z',
      status: 'pending',
    });
    testState.preboardingRevokeImpl.mockResolvedValue({ inviteId: INVITE_PENDING_ID, status: 'revoked' });
    testState.preboardingApproveImpl.mockResolvedValue({
      inviteId: INVITE_SUBMITTED_ID,
      employeeId: EMP_1_ID,
      status: 'approved',
    });
    testState.preboardingRejectImpl.mockResolvedValue({ inviteId: INVITE_SUBMITTED_ID, status: 'rejected' });
    const stepUpError = Object.assign(new Error('MFA step-up required'), { code: 'STEP_UP_REQUIRED' });
    testState.preboardingGetImpl.mockRejectedValueOnce(stepUpError).mockResolvedValueOnce(revealedDetail);

    const container = mount(
      <HrEmployeeSelfOnboardingPanel
        employeeId={EMP_1_ID}
        active={true}
        isGlobalOrg={true}
        orgSlug="demo-org"
      />,
    );

    await waitUntil(
      () => container.querySelectorAll('[data-testid="hr-peek-self-onboarding-row"]').length === 2,
      'invites listed in peek panel',
    );

    // Privacy consent badge & submitted legal name render before reveal; Global org hides VN-only BHXH badge.
    expect(container.querySelector('[data-testid="hr-peek-self-onboarding-consented"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="hr-peek-self-onboarding-submitted-name"]')?.textContent).toContain(
      'Alex Rivera',
    );
    expect(container.querySelector('[data-testid="hr-peek-badge-national-id"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="hr-peek-badge-tax-code"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="hr-peek-badge-bank"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="hr-peek-badge-emergency"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="hr-peek-badge-insurance"]')).toBeNull();

    // Generate link
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-peek-self-onboarding-generate"]')!);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-peek-self-onboarding-created"]') !== null,
      'created link alert shown',
    );
    expect(container.querySelector('[data-testid="hr-peek-self-onboarding-link-url"]')?.textContent).toContain(
      `/-/preboard#${VALID_TOKEN}`,
    );

    // Revoke pending link
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-peek-self-onboarding-revoke"]')!);
    });
    await waitUntil(() => testState.preboardingRevokeImpl.mock.calls.length === 1, 'revoke called');
    expect(testState.preboardingRevokeImpl).toHaveBeenCalledWith({ inviteId: INVITE_PENDING_ID });

    // Reveal triggers 5-min MFA StepUpPrompt first, then reveals Global fields (without VN BHXH) after MFA.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-peek-self-onboarding-reveal"]')!);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-peek-self-onboarding-stepup"]') !== null,
      'MFA step-up prompt shown',
    );
    await act(async () => {
      clickNode(container.querySelector('[data-testid="mock-stepup-verify"]')!);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-peek-self-onboarding-detail"]') !== null,
      'revealed Global self-onboarding detail shown after MFA step-up',
    );
    const revealedText = container.querySelector('[data-testid="hr-peek-self-onboarding-detail"]')?.textContent ?? '';
    expect(revealedText).toContain('Alex Rivera');
    expect(revealedText).toContain('alex@example.com');
    expect(revealedText).toContain('P98765432');
    expect(revealedText).toContain('US-TIN-8899');
    expect(revealedText).toContain('Mercury Bank');
    expect(revealedText).toContain('021000021');
    expect(revealedText).toContain('US1234567890');
    expect(revealedText).not.toContain('7901234568');

    // Approve & Reject mutations
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-peek-self-onboarding-approve"]')!);
    });
    await waitUntil(() => testState.preboardingApproveImpl.mock.calls.length === 1, 'approve called');
    expect(testState.preboardingApproveImpl).toHaveBeenCalledWith({ inviteId: INVITE_SUBMITTED_ID });

    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-peek-self-onboarding-reject"]')!);
    });
    await waitUntil(() => testState.preboardingRejectImpl.mock.calls.length === 1, 'reject called');
    expect(testState.preboardingRejectImpl).toHaveBeenCalledWith({ inviteId: INVITE_SUBMITTED_ID });

    // Re-rendering with a different employeeId clears both the one-time token and revealed PII immediately.
    await act(async () => {
      root?.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrEmployeeSelfOnboardingPanel
              employeeId={EMP_2_ID}
              active={true}
              isGlobalOrg={true}
              orgSlug="demo-org"
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    expect(container.querySelector('[data-testid="hr-peek-self-onboarding-created"]')).toBeNull();
    expect(container.querySelector('[data-testid="hr-peek-self-onboarding-detail"]')).toBeNull();

    // Unmounting while approve is in flight still invalidates HR queries so badges never stay stale.
    let resolveInFlightApprove: ((value: unknown) => void) | null = null;
    testState.preboardingApproveImpl.mockReset();
    testState.preboardingApproveImpl.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveInFlightApprove = resolve;
        }),
    );
    const invalidateSpy = vi.spyOn(testState.queryClient, 'invalidateQueries');
    await act(async () => {
      root?.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrEmployeeSelfOnboardingPanel
              employeeId={EMP_1_ID}
              active={true}
              isGlobalOrg={true}
              orgSlug="demo-org"
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-peek-self-onboarding-approve"]') !== null,
      'approve button ready for in-flight unmount test',
    );
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-peek-self-onboarding-approve"]')!);
    });
    await act(async () => {
      root?.unmount();
      root = null;
      dom?.setMountedRoot(null);
    });
    await act(async () => {
      resolveInFlightApprove?.({ inviteId: INVITE_SUBMITTED_ID, employeeId: EMP_1_ID, status: 'approved' });
      await Promise.resolve();
    });
    await waitUntil(() => invalidateSpy.mock.calls.length >= 3, 'HR queries invalidated even after unmount');
  });

  it('Public Self-Onboarding Portal adapts cleanly for Global orgs, skips already-filled fields, strips #token, and submits Global privacy payload', async () => {
    const viewPayload: HrPublicPreboardingView = {
      orgName: 'Acme Global Inc.',
      legalEntityName: 'Acme US LLC',
      localizationPack: 'global',
      baseCurrency: 'USD',
      inviteKind: 'employee_self_onboarding',
      requestedFields: null,
      existingFieldFlags: {
        hasBirthDate: true,
        hasPhone: true,
        hasAddress: false,
        hasEmergencyContact: false,
        hasNationalId: false,
        hasTaxCode: false,
        hasInsuranceNumber: false,
        hasBankPayout: false,
      },
      jobTitle: 'Product Designer',
      welcomeNote: 'Welcome aboard!',
      expectedStartDate: '2027-01-15',
      displayName: 'Taylor Brooks',
      expiresAt: '2026-12-31T10:00:00.000Z',
    };
    const submittedPayloads: Array<Record<string, unknown>> = [];
    let viewReturns404 = false;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/hr/preboarding/view')) {
        if (viewReturns404) {
          return new Response(JSON.stringify({ code: 'HR_PREBOARDING_NOT_FOUND' }), {
            status: 404,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify(viewPayload), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/hr/preboarding/submit')) {
        viewReturns404 = true;
        submittedPayloads.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return new Response(
          JSON.stringify({ inviteId: INVITE_SUBMITTED_ID, status: 'submitted', submittedAt: '2026-12-23T11:00:00.000Z' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    const replaceStateSpy = vi.fn();
    const container = mount(<PreboardingPublicPage />, {
      location: {
        pathname: '/-/preboard',
        search: '',
        hash: `#${VALID_TOKEN}`,
        origin: 'https://app.ludy.so',
      },
      history: { replaceState: replaceStateSpy },
    });

    await waitUntil(
      () => container.querySelector('[data-testid="preboarding-public-form"]') !== null,
      'Global public portal form rendered',
    );

    // Hash token stripped immediately.
    expect(replaceStateSpy).toHaveBeenCalledWith(null, '', '/-/preboard');

    // VN-only sections hidden on Global org.
    expect(container.querySelector('[data-testid="preboarding-vn-ocr-wrap"]')).toBeNull();
    expect(container.querySelector('[data-testid="preboarding-insurance-number"]')).toBeNull();
    expect(container.querySelector('[data-testid="preboarding-vn-dependents"]')).toBeNull();

    // Global fields & progress bar visible; already-filled fields skipped by default.
    expect(container.querySelector('[data-testid="preboarding-public-progress"]')?.getAttribute('aria-valuenow')).toBe('2');
    expect(container.querySelector('[data-testid="preboarding-public-progress"]')?.getAttribute('aria-valuemax')).toBe('7');
    expect(container.querySelector('[data-testid="preboarding-phone"]')).toBeNull();
    expect(container.querySelector('[data-testid="preboarding-birth-date"]')).toBeNull();
    expect(container.querySelector('[data-testid="preboarding-global-bank-name"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="preboarding-global-bank-routing"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="preboarding-emergency-contact"]')).not.toBeNull();

    // Toggle reveals already-filled fields; collapsing again excludes any hidden draft from submit.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="preboarding-public-toggle-filled"]')!);
    });
    expect(container.querySelector('[data-testid="preboarding-phone"]')).not.toBeNull();
    await act(async () => {
      setInputValue(container.querySelector('[data-testid="preboarding-phone"]')!, '+1 555-9999');
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="preboarding-public-toggle-filled"]')!);
    });
    expect(container.querySelector('[data-testid="preboarding-phone"]')).toBeNull();

    // Fill Global fields and submit.
    await act(async () => {
      setInputValue(container.querySelector('[data-testid="preboarding-national-id"]')!, 'US-PASS-778899');
      setInputValue(container.querySelector('[data-testid="preboarding-tax-code"]')!, 'TIN-123-45-6789');
      setInputValue(container.querySelector('[data-testid="preboarding-global-bank-name"]')!, 'Chase Bank');
      setInputValue(container.querySelector('[data-testid="preboarding-global-bank-routing"]')!, 'CHASUS33');
      setInputValue(container.querySelector('[data-testid="preboarding-bank-account"]')!, 'US0099887766');
      setInputValue(container.querySelector('[data-testid="preboarding-emergency-contact"]')!, 'Casey Brooks +1 555-0144');
      clickNode(container.querySelector('[data-testid="preboarding-pdpl-consent"]')!);
    });

    const form = container.querySelector('[data-testid="preboarding-public-form"]')!;
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });

    await waitUntil(
      () => container.querySelector('[data-testid="preboarding-public-submitted"]') !== null,
      'Global portal submitted state shown',
    );
    expect(submittedPayloads).toHaveLength(1);
    expect(submittedPayloads[0]).toMatchObject({
      token: VALID_TOKEN,
      pdplConsentAccepted: true,
      pdplNoticeVersion: HR_PREBOARDING_GLOBAL_PRIVACY_NOTICE_VERSION,
      displayName: 'Taylor Brooks',
      nationalId: 'US-PASS-778899',
      taxCode: 'TIN-123-45-6789',
      bankName: 'Chase Bank',
      bankRoutingCode: 'CHASUS33',
      bankAccount: 'US0099887766',
      emergencyContact: 'Casey Brooks +1 555-0144',
    });
    expect(submittedPayloads[0]?.phone).toBeUndefined();
    expect(submittedPayloads[0]?.insuranceNumber).toBeUndefined();
    expect(HR_PREBOARDING_PDPL_NOTICE_VERSION).toBe('2026-pdpl-v1');

    // Even if viewQuery refetches and receives 404 after submit, confirmation card stays visible (never flips to invalid link).
    await act(async () => {
      await testState.queryClient.refetchQueries({ queryKey: ['public-preboarding-view', VALID_TOKEN] });
    });
    expect(container.querySelector('[data-testid="preboarding-public-submitted"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="preboarding-public-invalid"]')).toBeNull();
  });

  it('enforces VI/EN i18n parity, zero em/en dashes, and #1210 Vy-only compliance across Stage 41 files', () => {
    assertI18nParity(
      enMessages.preboardingPublic as unknown as Record<string, unknown>,
      viMessages.preboardingPublic as unknown as Record<string, unknown>,
      'preboardingPublic',
    );
    assertI18nParity(
      enMessages.hrEmployees.quickAdd as unknown as Record<string, unknown>,
      viMessages.hrEmployees.quickAdd as unknown as Record<string, unknown>,
      'hrEmployees.quickAdd',
    );
    assertI18nParity(
      enMessages.hrEmployees.completeness as unknown as Record<string, unknown>,
      viMessages.hrEmployees.completeness as unknown as Record<string, unknown>,
      'hrEmployees.completeness',
    );
    assertI18nParity(
      enMessages.hrEmployees.selfOnboardingPanel as unknown as Record<string, unknown>,
      viMessages.hrEmployees.selfOnboardingPanel as unknown as Record<string, unknown>,
      'hrEmployees.selfOnboardingPanel',
    );

    const filesToAudit = [
      '../src/components/hr/hr-employee-self-onboarding-panel.tsx',
      '../src/routes/preboarding-public.tsx',
    ];
    for (const rel of filesToAudit) {
      const source = readFileSync(join(import.meta.dirname, rel), 'utf8');
      expect(source, `SPDX missing in ${rel}`).toContain('SPDX-License-Identifier: AGPL-3.0-only');
      expect(source, `em/en dash found in ${rel}`).not.toMatch(/[\u2013\u2014]/);
      expect(source, `#1210 violation in ${rel}`).not.toMatch(/Hỏi Ly|Ask Ly|trợ lý Ly|Ly chatbot/i);
      expect(source, `deprecated text-subtle-foreground in ${rel}`).not.toContain('text-subtle-foreground');
    }
  });
});
