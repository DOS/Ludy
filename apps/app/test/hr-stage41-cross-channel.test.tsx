// SPDX-License-Identifier: AGPL-3.0-only
// Stage 41 S41-5 Wave 2 (#11948, docs/plan/hr-stage41-self-onboarding.md):
// Web cross-channel verification suite covering:
//   - Quick-Add VN vs Global adaptation (hiding VN region/BHXH/VN bank select on Global;
//     showing hr-add-global-bank-code & Global SWIFT/BIC/routing + alphanumeric tax validation
//     in AddForm & EditForm)
//   - Retry-without-duplicate magic link generation (reusing employeeId on preboarding.create retry,
//     calling employees.add once, copying link, and never writing token to localStorage/sessionStorage)
//   - Missing-Docs progress badges + filter chips + URL deep-link hydration
//     (?missing=payroll_blocking, ?onboarding=submitted)
//   - Interactive VyWorkspacePage & VyTasksRail deep-link routing for
//     hr-onboarding-missing-payroll-fields and hr-self-onboarding-pending-review,
//     cross-org slug switch cache reset with distinct org feeds, viewer 403 fail-closed (0 watches),
//     and AI/Vy-off parity
//   - Global vs VN public self-onboarding portal rendering (PreboardingPublicPage), hash-token
//     stripping via history.replaceState, VN-only section gating (preboarding-vn-ocr-wrap,
//     preboarding-vn-dependents), and live form submission asserting exact privacy notice versions
//   - #1210 Vy-only compliance (zero "Ask Ly" / "Hỏi Ly" / coworker chat drawers across Stage 41 web files),
//     zero em/en dashes, and full vi/en i18n key, placeholder, and Vietnamese diacritic parity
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
  type HrActionFeedItem,
  type HrEmployeeList,
  type HrEmployeeSummary,
  type HrPreboardingInviteCreated,
  type HrPreboardingInviteSummary,
  type HrPublicPreboardingView,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import {
  HR_WATCH_ID_PREFIX,
  hrWatchHref,
  hrWatchStatus,
  hrWatchesToTasks,
  safeHrHref,
} from '../src/lib/vy-hr-watches.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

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

const LE_ID = '00000000-0000-7000-8000-000000041501';
const EMP_1_ID = '00000000-0000-7000-8000-000000041511';
const INVITE_PENDING_ID = '00000000-0000-7000-8000-000000041521';
const INVITE_SUBMITTED_ID = '00000000-0000-7000-8000-000000041522';
const VALID_TOKEN = 'stage41_cross_channel_token_1234567890abcde';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  slug: 'acme-us',
  modules: ['kernel', 'finance', 'hr'] as string[],
  desktop: true,
  canUseVy: true,
  aiEnabled: false,
  orgLocalizationPack: 'vn' as 'vn' | 'global',
  orgCurrency: 'VND',
  navigated: [] as Array<{ to?: string; href?: string; params?: Record<string, string>; search?: unknown }>,
  hrActionFeedBySlug: {} as Record<string, { items: HrActionFeedItem[] } | null>,
  employeesListCalls: [] as Array<HrEmployeeList | undefined>,
  employeesListRows: [] as HrEmployeeSummary[],
  preboardingListRows: [] as HrPreboardingInviteSummary[],
  addEmployeeImpl: vi.fn(),
  preboardingCreateImpl: vi.fn(),
  preboardingGetImpl: vi.fn(),
  preboardingRevokeImpl: vi.fn(),
  preboardingApproveImpl: vi.fn(),
  preboardingRejectImpl: vi.fn(),
  toastSpy: vi.fn(),
  routerResolvedListeners: new Set<() => void>(),
  routerReplaceCalls: [] as string[],
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement: h } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: state.slug }),
    useSearch: () => ({}),
    useNavigate: () => (opts: { to?: string; href?: string; params?: Record<string, string>; search?: unknown }) => {
      state.navigated.push(opts);
    },
    useRouter: () => ({
      navigate: vi.fn(),
      subscribe: (eventType: string, fn: () => void) => {
        if (eventType === 'onResolved') state.routerResolvedListeners.add(fn);
        return () => {
          state.routerResolvedListeners.delete(fn);
        };
      },
      history: {
        push: vi.fn(),
        replace: (nextUrl: string) => {
          state.routerReplaceCalls.push(nextUrl);
          queueMicrotask(() => {
            const qIdx = nextUrl.indexOf('?');
            const hashIdx = nextUrl.indexOf('#');
            const loc = (globalThis as { location?: { pathname?: string; search?: string; hash?: string } }).location;
            if (loc) {
              loc.pathname = qIdx >= 0 ? nextUrl.slice(0, qIdx) : hashIdx >= 0 ? nextUrl.slice(0, hashIdx) : nextUrl;
              loc.search = qIdx >= 0 ? nextUrl.slice(qIdx, hashIdx >= 0 ? hashIdx : undefined) : '';
              loc.hash = hashIdx >= 0 ? nextUrl.slice(hashIdx) : '';
            }
            for (const listener of state.routerResolvedListeners) listener();
          });
        },
      },
      state: { location: { pathname: `/${state.slug}/hr/employees` } },
    }),
    Link: ({
      children,
      to,
      params,
      search,
      hash,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      search?: Record<string, string>;
      hash?: string;
      [k: string]: unknown;
    }) => {
      const base = String(to ?? '').replace(/\$(\w+)/g, (_m, name: string) => params?.[name] ?? '');
      const entries = search ? Object.entries(search).filter(([, v]) => v !== undefined && v !== '') : [];
      const query = entries.length > 0 ? `?${new URLSearchParams(entries).toString()}` : '';
      return h('a', { href: `${base}${query}${hash ? `#${hash}` : ''}`, ...rest }, children);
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
  getConfig: () => ({ modules: state.modules, mailEnabled: true, aiEnabled: state.aiEnabled }),
}));

vi.mock('../src/lib/http-fetch.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/http-fetch.ts')>();
  return {
    ...actual,
    getCurrentOrg: () => state.slug,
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
          updatedAt: '2026-12-23T00:00:00Z',
          updatedBy: null,
        },
      ],
    })),
    listThreads: vi.fn(async () => ({ threads: [] })),
    listEvents: vi.fn(async () => ({ events: [] })),
  };
});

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
  return { HrProbationPanel: () => h('section') };
});
vi.mock('../src/components/hr-contract-renewal-drawer.tsx', async () => {
  const { createElement: h } = await import('react');
  return { HrContractRenewalDrawer: () => h('section') };
});
vi.mock('../src/components/hr-probation-queue-panel.tsx', async () => {
  const { createElement: h } = await import('react');
  return { HrProbationQueuePanel: () => h('section') };
});
vi.mock('../src/components/hr-contract-lifecycle-panel.tsx', async () => {
  const { createElement: h } = await import('react');
  return { HrContractLifecyclePanel: () => h('section') };
});
vi.mock('../src/components/hr/HrContractConversionHubPanel.tsx', async () => {
  const { createElement: h } = await import('react');
  return { HrContractConversionHubPanel: () => h('section') };
});
vi.mock('../src/components/hr/HrOffboardingPackCard.tsx', async () => {
  const { createElement: h } = await import('react');
  return { HrOffboardingPackCard: () => h('section') };
});
vi.mock('../src/components/hr/HrOffboardingHubPanel.tsx', async () => {
  const { createElement: h } = await import('react');
  return { HrOffboardingHubPanel: () => h('section') };
});
vi.mock('../src/components/hr-team-directory-panel.tsx', async () => {
  const { createElement: h } = await import('react');
  return { HrTeamDirectoryWorkspace: () => h('section'), HrTeammateOverlapAlert: () => null };
});
vi.mock('../src/components/hr-employee-documents-panels.tsx', async () => {
  const { createElement: h } = await import('react');
  return { HrEmployeeDocumentsWorkspace: () => h('section'), HrEmployeeDocumentsPanel: () => h('section') };
});
vi.mock('../src/components/hr-certificates-panels.tsx', async () => {
  const { createElement: h } = await import('react');
  return { HrCertificatesWorkspace: () => h('section'), HrEmployeeCertificatesPanel: () => h('section') };
});
vi.mock('../src/components/hr-stage6c-panels.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    HrAddendumPanel: () => h('section'),
    HrAssetsLedgerPanel: () => h('section'),
    HrAssetsPanel: () => h('section'),
    HrCareerTimelinePanel: () => h('section'),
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
  return { HrOffboardingPanel: () => h('section'), HrOneOnOnePanel: () => h('section'), HrPulseAdminPanel: () => h('section') };
});
vi.mock('../src/components/hr-leave-panel.tsx', async () => {
  const { createElement: h } = await import('react');
  return { LeaveBalancePanel: () => h('section') };
});
vi.mock('../src/components/hr-severance-panel.tsx', async () => {
  const { createElement: h } = await import('react');
  return { SeveranceCalculatorPanel: () => h('section') };
});
vi.mock('../src/components/hr-record-minutes-panel.tsx', async () => {
  const { createElement: h } = await import('react');
  return { HrRecordMinutesPanel: () => h('section') };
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

vi.mock('../src/lib/toast.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/toast.ts')>();
  return {
    ...actual,
    toast: (...args: Parameters<typeof actual.toast>) => {
      state.toastSpy(...args);
      return actual.toast(...args);
    },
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
          return (opts?: { input?: unknown }) => {
            const joined = path.join('.');
            const queryKey = opts?.input !== undefined ? [...path, opts.input] : [...path, {}];
            return {
              queryKey,
              queryFn: async () => {
                if (joined === 'org.get') {
                  return {
                    id: '00000000-0000-7000-8000-000000041500',
                    slug: state.slug,
                    name: 'Cross Channel Co',
                    role: 'owner',
                    localizationPack: state.orgLocalizationPack,
                    baseCurrency: state.orgCurrency,
                    currency: state.orgCurrency,
                    members: [],
                  };
                }
                if (joined === 'me.get') {
                  return {
                    userId: '00000000-0000-7000-8000-000000041509',
                    orgs: [
                      { slug: 'acme-us', orgId: 'org-acme-us', role: 'owner' },
                      { slug: 'saigon-vn', orgId: 'org-saigon-vn', role: 'owner' },
                    ],
                  };
                }
                if (joined === 'ai.meter') {
                  return {
                    aiOn: state.aiEnabled,
                    percent: 10,
                    state: 'ok',
                    scope: 'org',
                    resetAt: '2026-12-31T00:00:00Z',
                    used: 10,
                    limit: 100,
                    remaining: 90,
                  };
                }
                if (joined === 'legalEntities.list') {
                  return [{ id: LE_ID, name: 'Default Entity', taxCode: null, isDefault: true }];
                }
                if (joined === 'hr.departments.list') return [];
                if (joined === 'hr.payroll.employees.linkSummary') {
                  return { totalCount: state.employeesListRows.length, linkedUserIds: [] };
                }
                if (joined === 'hr.payroll.employees.list') {
                  state.employeesListCalls.push(opts?.input as HrEmployeeList | undefined);
                  return state.employeesListRows;
                }
                if (joined === 'hr.preboarding.list') return state.preboardingListRows;
                if (joined === 'hr.preboarding.get') return state.preboardingGetImpl(opts?.input);
                if (joined === 'hr.today.actionFeed') {
                  const feed = state.hrActionFeedBySlug[state.slug];
                  if (feed === null) {
                    throw Object.assign(new Error('Forbidden'), { status: 403 });
                  }
                  const items = feed?.items ?? [];
                  return {
                    asOfDate: '2026-12-24',
                    todayVn: '2026-12-24',
                    windowDays: 30,
                    legalEntityId: LE_ID,
                    llmCost: 0,
                    bucketCounts: {
                      total: items.length,
                      overdue: 0,
                      within_7d: 0,
                      days_8_15: 0,
                      days_16_30: 0,
                      attention: items.length,
                    },
                    items,
                    weeklyBrief: { totalCount: 0, overdueCount: 0, within7dCount: 0, bullets: [] },
                  };
                }
                if (joined === 'org.apps') return { apps: [] };
                if (joined === 'hr.probation.preview') return null;
                if (joined === 'tasks.list') return [];
                if (joined === 'today.list') return { items: [] };
                if (joined === 'chart.get') return { positions: [] };
                if (joined === 'chart.templates') return { templates: [] };
                return [];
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
        payroll: {
          employees: {
            add: (input: unknown) => state.addEmployeeImpl(input),
          },
        },
        preboarding: {
          create: (input: unknown) => state.preboardingCreateImpl(input),
          revoke: (input: unknown) => state.preboardingRevokeImpl(input),
          approve: (input: unknown) => state.preboardingApproveImpl(input),
          reject: (input: unknown) => state.preboardingRejectImpl(input),
        },
      },
      auth: {
        twoFactorVerify: vi.fn().mockResolvedValue({ ok: true }),
      },
    },
    queryClient: state.qc,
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
const { EditForm, blankEditDraft, buildEditPayload, globalBankCodeOk } = await import(
  '../src/components/hr/hr-employee-peek-sheet.tsx'
);
const { PreboardingPublicPage } = await import('../src/routes/preboarding-public.tsx');
const { VyWorkspacePage } = await import('../src/routes/vy-workspace.tsx');
const { I18nProvider, OrgCurrencyProvider } = await import('../src/i18n/provider.tsx');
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

function flattenStrings(obj: unknown, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  if (!obj || typeof obj !== 'object') return out;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') {
      out[key] = v;
    } else if (v && typeof v === 'object') {
      Object.assign(out, flattenStrings(v, key));
    }
  }
  return out;
}

function extractPlaceholders(value: string): string[] {
  return [...value.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]!).sort();
}

function makeSummary(overrides: Partial<HrEmployeeSummary> = {}): HrEmployeeSummary {
  return {
    id: EMP_1_ID,
    legalEntityId: LE_ID,
    displayName: 'Alex Onboarding',
    departmentId: null,
    departmentName: 'Product',
    jobTitle: 'Engineer',
    linkedUserId: null,
    linkedMemberName: null,
    status: 'active',
    endedOn: null,
    isForeign: false,
    workPermitExempt: false,
    workPermitExpiresOn: null,
    hasWorkPermitNumber: false,
    current: {
      id: '00000000-0000-7000-8000-000000041599',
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
    completenessDone: 5,
    completenessTotal: 8,
    payrollBlockingMissing: ['nationalId', 'taxCode', 'bankPayout'],
    profileDocsMissing: ['emergencyContact'],
    latestSelfOnboardingStatus: 'submitted',
    latestSelfOnboardingInviteId: INVITE_SUBMITTED_ID,
    ...overrides,
  };
}

describe('HR Stage 41 S41-5 Web Cross-Channel Verification (#11948)', () => {
  const domHarness = createScopedDomHarness();
  const originalFetch = globalThis.fetch;
  const savedGlobalDescriptors: Array<{ target: object; key: PropertyKey; desc: PropertyDescriptor | undefined }> = [];

  function setTrackedGlobal(target: object, key: PropertyKey, value: unknown): void {
    savedGlobalDescriptors.push({
      target,
      key,
      desc: Object.getOwnPropertyDescriptor(target, key),
    });
    Object.defineProperty(target, key, { value, configurable: true });
  }

  beforeEach(() => {
    state.qc.clear();
    state.slug = 'acme-us';
    state.modules = ['kernel', 'finance', 'hr'];
    state.desktop = true;
    state.canUseVy = true;
    state.aiEnabled = false;
    state.orgLocalizationPack = 'vn';
    state.orgCurrency = 'VND';
    state.navigated = [];
    state.hrActionFeedBySlug = {};
    state.employeesListCalls = [];
    state.employeesListRows = [];
    state.preboardingListRows = [];
    state.addEmployeeImpl.mockReset();
    state.preboardingCreateImpl.mockReset();
    state.preboardingGetImpl.mockReset();
    state.preboardingRevokeImpl.mockReset();
    state.preboardingApproveImpl.mockReset();
    state.preboardingRejectImpl.mockReset();
    state.toastSpy.mockReset();
    state.routerReplaceCalls = [];
    setActiveLocale('en');
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    while (savedGlobalDescriptors.length > 0) {
      const entry = savedGlobalDescriptors.pop()!;
      if (entry.desc) {
        Object.defineProperty(entry.target, entry.key, entry.desc);
      } else {
        Reflect.deleteProperty(entry.target, entry.key);
      }
    }
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('verifies Quick-Add VN vs Global adaptation and EditForm Global routing validation', () => {
    // Validation helpers accept Global alphanumeric TIN / SWIFT-BIC-routing and reject invalid strings.
    expect(globalTaxCodeOk('US-TIN-9988')).toBe(true);
    expect(globalTaxCodeOk('GB123456789')).toBe(true);
    expect(globalTaxCodeOk('AB')).toBe(false);
    expect(globalBankCodeOk('CHASUS33')).toBe(true);
    expect(globalBankCodeOk('021000021')).toBe(true);
    expect(globalBankCodeOk('X')).toBe(false);

    // VN AddForm renders VN region/BHXH/VN bank select and hides Global bank code input.
    const vnHtml = renderToStaticMarkup(
      <QueryClientProvider client={state.qc}>
        <I18nProvider>
          <AddForm isGlobalOrg={false} onClose={() => undefined} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(vnHtml).toContain('id="hr-add-region"');
    expect(vnHtml).toContain('id="hr-add-insurance"');
    expect(vnHtml).toContain('id="hr-add-bank"');
    expect(vnHtml).toContain('data-testid="hr-employee-save-and-link"');
    expect(vnHtml).not.toContain('data-testid="hr-add-global-bank-code"');

    // Global AddForm hides VN region/BHXH/VN bank select and renders Global SWIFT/routing input.
    const glHtml = renderToStaticMarkup(
      <QueryClientProvider client={state.qc}>
        <I18nProvider>
          <OrgCurrencyProvider currency="USD">
            <AddForm isGlobalOrg={true} onClose={() => undefined} />
          </OrgCurrencyProvider>
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(glHtml).not.toContain('id="hr-add-region"');
    expect(glHtml).not.toContain('id="hr-add-insurance"');
    expect(glHtml).toContain('data-testid="hr-add-global-bank-code"');
    expect(glHtml).toContain('data-testid="hr-employee-save-and-link"');
    expect(glHtml).not.toMatch(/BHXH|Vùng lương|VND|₫|Ask Ly|Hỏi Ly/i);

    // EditForm payload preserves Global routing code & tax code and supports clearing bankCode.
    const draft = {
      ...blankEditDraft(),
      bank: 'chasus33',
      tax: 'US-TIN-7788',
      account: 'GB29NWBK60161331926819',
    };
    const editPayload = buildEditPayload(EMP_1_ID, draft);
    expect(editPayload).toMatchObject({
      bankCode: 'CHASUS33',
      taxCode: 'US-TIN-7788',
      accountNumber: 'GB29NWBK60161331926819',
    });
    expect(
      buildEditPayload(EMP_1_ID, {
        ...blankEditDraft(),
        account: 'GB29NWBK60161331926819',
        clear: { ...blankEditDraft().clear, bank: true },
      }),
    ).toMatchObject({
      bankCode: null,
    });

    const glEditHtml = renderToStaticMarkup(
      <QueryClientProvider client={state.qc}>
        <I18nProvider>
          <OrgCurrencyProvider currency="USD">
            <EditForm
              isGlobalOrg={true}
              employee={{
                status: 'active',
                legalEntityId: LE_ID,
                displayName: 'Grace Global',
                departmentId: null,
                jobTitle: 'Designer',
                address: null,
                hasIdentityNumber: true,
                hasAccountNumber: true,
                bankCode: 'BARCGB22',
                birthDate: null,
                taxCode: 'US-TIN-44',
                insuranceNumber: null,
                isForeign: false,
                workPermitExempt: false,
                workPermitExpiresOn: null,
                hasWorkPermitNumber: false,
              }}
              departments={[]}
              draft={draft}
              onChange={() => undefined}
              pending={false}
              onSubmit={() => undefined}
              onCancel={() => undefined}
            />
          </OrgCurrencyProvider>
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(glEditHtml).toContain('data-testid="hr-edit-global-bank-code"');
    expect(glEditHtml).toContain('data-testid="hr-edit-clear-bank"');
    expect(glEditHtml).not.toContain('id="hr-edit-insurance"');
    expect(glEditHtml).not.toMatch(/Vùng lương|Ask Ly|Hỏi Ly/i);
  });

  it('verifies retry-without-duplicate magic link generation and zero localStorage/sessionStorage token persistence', async () => {
    expect(HR_PREBOARDING_TOKEN_PATTERN.test(VALID_TOKEN)).toBe(true);

    const lsSet = vi.fn();
    const ssSet = vi.fn();
    const clipWrite = vi.fn().mockResolvedValue(undefined);

    const createdLink: HrPreboardingInviteCreated = {
      inviteId: INVITE_PENDING_ID,
      token: VALID_TOKEN,
      path: `/-/preboard#${VALID_TOKEN}`,
      expiresAt: '2027-01-01T00:00:00Z',
      status: 'pending',
    };

    state.addEmployeeImpl.mockResolvedValue({ employeeId: EMP_1_ID });
    state.preboardingCreateImpl
      .mockRejectedValueOnce(new Error('transient network error'))
      .mockResolvedValueOnce(createdLink);

    const body = domHarness.installScopedDom();
    setTrackedGlobal(globalThis, 'location', {
      origin: 'https://app.ludy.so',
      pathname: '/acme-us/hr/employees',
      search: '',
      hash: '',
    });
    setTrackedGlobal(globalThis, 'localStorage', {
      getItem: () => null,
      setItem: lsSet,
      removeItem: vi.fn(),
    });
    setTrackedGlobal(globalThis, 'sessionStorage', {
      getItem: () => null,
      setItem: ssSet,
      removeItem: vi.fn(),
    });
    setTrackedGlobal(globalThis.navigator, 'clipboard', { writeText: clipWrite });

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <OrgCurrencyProvider currency="USD">
              <AddForm isGlobalOrg={true} orgSlug="acme-us" onClose={() => undefined} onSaved={() => undefined} />
            </OrgCurrencyProvider>
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    const nameInput = container.querySelector('#hr-add-name')!;
    const wageInput = container.querySelector('#hr-add-wage')!;
    await act(async () => {
      setInputValue(nameInput, 'Taylor Retry Safe');
      setInputValue(wageInput, '5000');
    });

    const submitAndLinkBtn = container.querySelector('[data-testid="hr-employee-save-and-link"]')!;
    await act(async () => {
      clickNode(submitAndLinkBtn);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-quick-add-link-retry-card"]') !== null,
      'retry card displayed after link failure',
    );
    expect(state.addEmployeeImpl).toHaveBeenCalledTimes(1);
    expect(state.preboardingCreateImpl).toHaveBeenCalledTimes(1);

    // Retry reuses existing employeeId and NEVER duplicates employees.add!
    const retryBtn = container.querySelector('[data-testid="hr-quick-add-link-retry"]')!;
    await act(async () => {
      clickNode(retryBtn);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-quick-add-link-card"]') !== null,
      'quick-add magic link card rendered after retry',
    );
    const copyBtn = container.querySelector('[data-testid="hr-quick-add-link-copy"]')!;
    await act(async () => {
      clickNode(copyBtn);
    });
    await waitUntil(() => clipWrite.mock.calls.length === 1, 'clipboard writeText called with magic link');

    expect(state.addEmployeeImpl).toHaveBeenCalledTimes(1);
    expect(state.preboardingCreateImpl).toHaveBeenLastCalledWith({
      employeeId: EMP_1_ID,
      inviteKind: 'employee_self_onboarding',
    });
    expect(clipWrite).toHaveBeenCalledWith(`https://app.ludy.so/-/preboard#${VALID_TOKEN}`);
    expect(lsSet).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining(VALID_TOKEN));
    expect(ssSet).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining(VALID_TOKEN));
  });

  it('verifies Missing-Docs badges, filter chips, and ?missing=payroll_blocking / ?onboarding=submitted deep-link hydration', async () => {
    expect(readInitialMissingFilter('?missing=payroll_blocking')).toBe('payroll_blocking');
    expect(readInitialMissingFilter('?missing=docs')).toBe('docs');
    expect(readInitialMissingFilter('?missing=complete')).toBe('complete');
    expect(readInitialMissingFilter('?missing=invalid')).toBe('');
    expect(readInitialOnboardingFilter('?onboarding=submitted')).toBe('submitted');
    expect(readInitialOnboardingFilter('?onboarding=pending')).toBe('pending');
    expect(readInitialOnboardingFilter('?onboarding=complete')).toBe('');
    expect(readInitialOnboardingFilter('?onboarding=bogus')).toBe('');

    state.orgLocalizationPack = 'global';
    state.orgCurrency = 'USD';
    state.employeesListRows = [
      makeSummary({
        displayName: 'Jordan Missing Blockers',
        completenessDone: 5,
        completenessTotal: 8,
        payrollBlockingMissing: ['nationalId', 'taxCode'],
        latestSelfOnboardingStatus: 'submitted',
      }),
    ];

    const body = domHarness.installScopedDom();
    setTrackedGlobal(globalThis, 'location', {
      origin: 'https://app.ludy.so',
      pathname: '/acme-us/hr/employees',
      search: '?missing=payroll_blocking',
      hash: '',
    });

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <OrgCurrencyProvider currency="USD">
              <HrEmployeesPage />
            </OrgCurrencyProvider>
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(
      () => Boolean(container.querySelector('[data-testid="hr-employee-completeness-badge"]')),
      'employee completeness badge rendered',
    );

    expect(state.employeesListCalls.some((c) => c?.missing === 'payroll_blocking')).toBe(true);
    expect(container.querySelector('[data-testid="hr-employee-completeness-badge"]')?.textContent).toContain('5/8');
    expect(container.querySelector('[data-testid="hr-employee-payroll-blocker-badge"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="hr-employee-pending-review-badge"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="hr-filter-chip-submitted"]')).toBeTruthy();

    // Clicking the Submitted filter chip updates query to onboarding=submitted.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-filter-chip-submitted"]')!);
    });
    await waitUntil(
      () => state.employeesListCalls.some((c) => c?.onboarding === 'submitted'),
      'employees list filtered by onboarding=submitted',
    );
  });

  it('verifies interactive VyWorkspacePage & VyTasksRail Stage 41 watch routing, org-scoped hrefs across tenant switch, viewer 403 fail-closed, and AI/Vy-off parity', async () => {
    const missingWatch: HrActionFeedItem = {
      id: 'hr-onboarding-missing-payroll-fields',
      category: 'onboarding_missing_payroll_fields',
      bucket: 'attention',
      count: 2,
      dueDate: null,
      daysRemaining: null,
      severity: 'warn',
      href: '/hr/employees?missing=payroll_blocking',
    };
    const pendingWatch: HrActionFeedItem = {
      id: 'hr-self-onboarding-pending-review',
      category: 'self_onboarding_pending_review',
      bucket: 'attention',
      count: 1,
      dueDate: null,
      daysRemaining: null,
      severity: 'info',
      href: '/hr/employees?onboarding=submitted',
    };

    expect(hrWatchStatus(missingWatch)).toBe('needsInput');
    expect(hrWatchStatus(pendingWatch)).toBe('readyForReview');
    expect(hrWatchHref(missingWatch)).toBe('/hr/employees?missing=payroll_blocking');
    expect(hrWatchHref(pendingWatch)).toBe('/hr/employees?onboarding=submitted');
    expect(safeHrHref('/hr/employees?missing=payroll_blocking')).toBe('/hr/employees?missing=payroll_blocking');
    expect(safeHrHref('/hr/employees?onboarding=submitted')).toBe('/hr/employees?onboarding=submitted');
    expect(safeHrHref('https://evil.example/hr/employees?missing=payroll_blocking')).toBeNull();

    const mapped = hrWatchesToTasks([missingWatch, pendingWatch], {
      ownerName: 'Ly',
      title: (id) => enMessages.hrEmployees.actionFeed.items[id],
      count: (n) => `${n} items`,
      due: (d) => `Due ${d}`,
      noDue: 'No due date',
      sourceType: 'HR',
      openStep: 'Open HR',
    });
    expect(mapped.map((m) => ({ id: m.id, href: m.href, status: m.status, owner: m.owner }))).toEqual([
      {
        id: `${HR_WATCH_ID_PREFIX}hr-onboarding-missing-payroll-fields`,
        href: '/hr/employees?missing=payroll_blocking',
        status: 'needsInput',
        owner: 'Ly',
      },
      {
        id: `${HR_WATCH_ID_PREFIX}hr-self-onboarding-pending-review`,
        href: '/hr/employees?onboarding=submitted',
        status: 'readyForReview',
        owner: 'Ly',
      },
    ]);

    // 1. Interactive VyWorkspacePage 1-click routing for 'acme-us' (2 watches).
    state.slug = 'acme-us';
    state.hrActionFeedBySlug = {
      'acme-us': { items: [missingWatch, pendingWatch] },
      'saigon-vn': { items: [pendingWatch] },
    };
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
    await waitUntil(
      () => container.querySelectorAll('[data-testid="vy-rail-hr-watch"]').length === 2,
      'VyTasksRail Stage 41 watches rendered for acme-us',
    );
    const buttons = container.querySelectorAll('[data-testid="vy-rail-hr-watch"]');
    await act(async () => {
      clickNode(buttons[0]!);
      clickNode(buttons[1]!);
    });
    expect(state.navigated).toEqual([
      { href: '/acme-us/hr/employees?missing=payroll_blocking' },
      { href: '/acme-us/hr/employees?onboarding=submitted' },
    ]);

    // 2. Switching tenant slug to 'saigon-vn' with a fresh query cache drops acme-us watches and routes to /saigon-vn/.
    state.navigated = [];
    state.slug = 'saigon-vn';
    state.qc.clear();
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <VyWorkspacePage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await waitUntil(
      () => container.querySelectorAll('[data-testid="vy-rail-hr-watch"]').length === 1,
      'VyTasksRail updated to 1 saigon-vn watch after org switch',
    );
    const switchedButtons = container.querySelectorAll('[data-testid="vy-rail-hr-watch"]');
    expect(switchedButtons).toHaveLength(1);
    await act(async () => {
      clickNode(switchedButtons[0]!);
    });
    expect(state.navigated).toEqual([{ href: '/saigon-vn/hr/employees?onboarding=submitted' }]);

    // 3. Viewer 403 fails closed with 0 watches rendered.
    await domHarness.teardownScopedDom();
    state.qc.clear();
    state.navigated = [];
    state.slug = 'acme-us';
    state.hrActionFeedBySlug = { 'acme-us': null };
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
    await waitUntil(
      () => state.qc.getQueryState(['hr', 'today', 'actionFeed', { windowDays: 30 }])?.status === 'error',
      'viewer 403 query settled',
    );
    expect(container403.querySelectorAll('[data-testid="vy-rail-hr-watch"]')).toHaveLength(0);

    // 4. AI/Vy off (canUseVy = false, aiEnabled = false) still renders deterministic Stage 41 watches.
    await domHarness.teardownScopedDom();
    state.qc.clear();
    state.navigated = [];
    state.slug = 'acme-us';
    state.canUseVy = false;
    state.aiEnabled = false;
    state.hrActionFeedBySlug = { 'acme-us': { items: [pendingWatch] } };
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
    await waitUntil(
      () => containerVyOff.querySelectorAll('[data-testid="vy-rail-hr-watch"]').length === 1,
      'Vy-off Stage 41 watch rendered',
    );
    await act(async () => {
      clickNode(containerVyOff.querySelector('[data-testid="vy-rail-hr-watch"]')!);
    });
    expect(state.navigated[0]?.href).toBe('/acme-us/hr/employees?onboarding=submitted');
  });

  it('verifies Global vs VN PreboardingPublicPage rendering, hash-token stripping, VN-only section gating, and live privacy notice payloads', async () => {
    const runAndSubmitPortal = async (pack: 'vn' | 'global') => {
      await domHarness.teardownScopedDom();
      state.qc.clear();
      const replaceStateSpy = vi.fn();
      const lsSet = vi.fn();
      const ssSet = vi.fn();
      const submitPayloads: Array<Record<string, unknown>> = [];

      const viewPayload: HrPublicPreboardingView = {
        orgName: pack === 'global' ? 'Acme Global LLC' : 'Cong ty VN',
        legalEntityName: pack === 'global' ? 'Acme US LLC' : 'Cong ty TNHH VN',
        localizationPack: pack,
        baseCurrency: pack === 'global' ? 'USD' : 'VND',
        inviteKind: 'employee_self_onboarding',
        requestedFields: null,
        existingFieldFlags: {
          hasBirthDate: pack === 'global',
          hasPhone: pack === 'global',
          hasAddress: false,
          hasEmergencyContact: false,
          hasNationalId: false,
          hasTaxCode: false,
          hasInsuranceNumber: false,
          hasBankPayout: false,
        },
        jobTitle: 'Engineer',
        welcomeNote: 'Welcome aboard!',
        expectedStartDate: '2026-06-01',
        displayName: pack === 'global' ? 'Hannah Global' : 'Nguyen Van A',
        expiresAt: '2027-01-01T00:00:00Z',
      };

      const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/api/hr/preboarding/view')) {
          return new Response(JSON.stringify(viewPayload), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.endsWith('/api/hr/preboarding/submit')) {
          submitPayloads.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
          return new Response(
            JSON.stringify({
              inviteId: INVITE_SUBMITTED_ID,
              status: 'submitted',
              submittedAt: '2026-12-24T00:00:00Z',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ code: 'NOT_FOUND' }), { status: 404 });
      });

      const body = domHarness.installScopedDom();
      setTrackedGlobal(globalThis, 'location', {
        origin: 'https://app.ludy.so',
        pathname: '/-/preboard',
        search: '',
        hash: `#${VALID_TOKEN}`,
      });
      setTrackedGlobal(globalThis, 'history', { replaceState: replaceStateSpy });
      setTrackedGlobal(globalThis, 'localStorage', {
        getItem: () => null,
        setItem: lsSet,
        removeItem: vi.fn(),
      });
      setTrackedGlobal(globalThis, 'sessionStorage', {
        getItem: () => null,
        setItem: ssSet,
        removeItem: vi.fn(),
      });
      globalThis.fetch = fetchSpy as typeof fetch;

      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      await act(async () => {
        root.render(
          <QueryClientProvider client={state.qc}>
            <I18nProvider>
              <PreboardingPublicPage />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

      await waitUntil(
        () => container.querySelector('[data-testid="preboarding-public-form"]') !== null,
        `${pack} portal form rendered`,
      );

      // Hash token stripped from URL bar and never persisted to storage.
      expect(replaceStateSpy).toHaveBeenCalledWith(null, '', '/-/preboard');
      expect(lsSet).not.toHaveBeenCalled();
      expect(ssSet).not.toHaveBeenCalled();

      const hasOcrWrap = container.querySelector('[data-testid="preboarding-vn-ocr-wrap"]') !== null;
      const hasInsurance = container.querySelector('[data-testid="preboarding-insurance-number"]') !== null;
      const hasDependents = container.querySelector('[data-testid="preboarding-vn-dependents"]') !== null;

      // Fill inputs, check privacy consent, and submit form.
      await act(async () => {
        if (pack === 'global') {
          setInputValue(container.querySelector('[data-testid="preboarding-national-id"]')!, 'US-PASS-778899');
          setInputValue(container.querySelector('[data-testid="preboarding-tax-code"]')!, 'TIN-123-45-6789');
          setInputValue(container.querySelector('[data-testid="preboarding-global-bank-name"]')!, 'Chase Bank');
          setInputValue(container.querySelector('[data-testid="preboarding-global-bank-routing"]')!, 'CHASUS33');
          setInputValue(container.querySelector('[data-testid="preboarding-bank-account"]')!, 'US0099887766');
        } else {
          setInputValue(container.querySelector('[data-testid="preboarding-national-id"]')!, '079095001122');
          setInputValue(container.querySelector('[data-testid="preboarding-tax-code"]')!, '0123456789');
        }
        clickNode(container.querySelector('[data-testid="preboarding-pdpl-consent"]')!);
      });

      const form = container.querySelector('[data-testid="preboarding-public-form"]')!;
      await act(async () => {
        form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      });
      await waitUntil(
        () => container.querySelector('[data-testid="preboarding-public-submitted"]') !== null,
        `${pack} portal submitted`,
      );

      return {
        text: container.textContent ?? '',
        hasOcrWrap,
        hasInsurance,
        hasDependents,
        submitPayloads,
      };
    };

    // Global portal hides VN OCR / BHXH / dependents and submits 2026-global-privacy-v1.
    const globalPortal = await runAndSubmitPortal('global');
    expect(globalPortal.hasOcrWrap).toBe(false);
    expect(globalPortal.hasInsurance).toBe(false);
    expect(globalPortal.hasDependents).toBe(false);
    expect(globalPortal.text).not.toMatch(/BHXH|CCCD|Mau 08|Mẫu 08|VND|₫|Ask Ly|Hỏi Ly/i);
    expect(globalPortal.submitPayloads).toHaveLength(1);
    expect(globalPortal.submitPayloads[0]).toMatchObject({
      token: VALID_TOKEN,
      pdplConsentAccepted: true,
      pdplNoticeVersion: HR_PREBOARDING_GLOBAL_PRIVACY_NOTICE_VERSION,
      nationalId: 'US-PASS-778899',
      taxCode: 'TIN-123-45-6789',
      bankName: 'Chase Bank',
      bankRoutingCode: 'CHASUS33',
      bankAccount: 'US0099887766',
    });
    expect(globalPortal.submitPayloads[0]?.insuranceNumber).toBeUndefined();

    // VN portal renders VN OCR / BHXH / dependents and submits 2026-pdpl-v1.
    const vnPortal = await runAndSubmitPortal('vn');
    expect(vnPortal.hasOcrWrap).toBe(true);
    expect(vnPortal.hasInsurance).toBe(true);
    expect(vnPortal.hasDependents).toBe(true);
    expect(vnPortal.text).not.toMatch(/Ask Ly|Hỏi Ly/i);
    expect(vnPortal.submitPayloads).toHaveLength(1);
    expect(vnPortal.submitPayloads[0]).toMatchObject({
      token: VALID_TOKEN,
      pdplConsentAccepted: true,
      pdplNoticeVersion: HR_PREBOARDING_PDPL_NOTICE_VERSION,
      nationalId: '079095001122',
      taxCode: '0123456789',
    });
  });

  it('enforces #1210 Vy-only compliance, zero em/en dashes, and full vi/en i18n parity across Stage 41 web files', () => {
    const appRoot = join(import.meta.dirname, '..');
    const stage41WebFiles = [
      'src/routes/hr-employees.tsx',
      'src/routes/preboarding-public.tsx',
      'src/components/hr/hr-employee-peek-sheet.tsx',
      'src/components/hr/hr-employee-self-onboarding-panel.tsx',
      'src/components/hr-action-feed-panel.tsx',
      'src/lib/vy-hr-watches.ts',
    ];
    for (const rel of stage41WebFiles) {
      const content = readFileSync(join(appRoot, rel), 'utf8');
      expect(content, `${rel} #1210`).not.toMatch(/Hỏi Ly|Ask Ly|trợ lý Ly|chatbot/i);
      expect(content, `${rel} no em/en dash`).not.toMatch(/[\u2013\u2014]/);
    }

    const namespaces = [
      ['preboardingPublic', enMessages.preboardingPublic, viMessages.preboardingPublic],
      ['hrEmployees.quickAdd', enMessages.hrEmployees.quickAdd, viMessages.hrEmployees.quickAdd],
      ['hrEmployees.completeness', enMessages.hrEmployees.completeness, viMessages.hrEmployees.completeness],
      [
        'hrEmployees.selfOnboardingPanel',
        enMessages.hrEmployees.selfOnboardingPanel,
        viMessages.hrEmployees.selfOnboardingPanel,
      ],
    ] as const;

    const vnDiacritics = /[àáảãạăằắẳẵặâầấẩẫậđèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵ]/i;
    let totalVi = 0;
    let diacriticVi = 0;

    for (const [name, enNs, viNs] of namespaces) {
      const enFlat = flattenStrings(enNs);
      const viFlat = flattenStrings(viNs);
      expect(Object.keys(viFlat).sort(), `${name} keys`).toEqual(Object.keys(enFlat).sort());
      for (const [k, enVal] of Object.entries(enFlat)) {
        const viVal = viFlat[k]!;
        expect(enVal.trim().length, `${name}.${k} en non-empty`).toBeGreaterThan(0);
        expect(viVal.trim().length, `${name}.${k} vi non-empty`).toBeGreaterThan(0);
        expect(enVal, `${name}.${k} en no dash`).not.toMatch(/[\u2013\u2014]/);
        expect(viVal, `${name}.${k} vi no dash`).not.toMatch(/[\u2013\u2014]/);
        expect(enVal, `${name}.${k} en #1210`).not.toMatch(/Ask Ly|Hỏi Ly/i);
        expect(viVal, `${name}.${k} vi #1210`).not.toMatch(/Ask Ly|Hỏi Ly/i);
        expect(extractPlaceholders(viVal), `${name}.${k} placeholders`).toEqual(extractPlaceholders(enVal));
        totalVi += 1;
        if (vnDiacritics.test(viVal)) diacriticVi += 1;
      }
    }

    for (const watchKey of ['hr-onboarding-missing-payroll-fields', 'hr-self-onboarding-pending-review'] as const) {
      const enTitle = enMessages.hrEmployees.actionFeed.items[watchKey];
      const viTitle = viMessages.hrEmployees.actionFeed.items[watchKey];
      expect(enTitle.length).toBeGreaterThan(0);
      expect(viTitle.length).toBeGreaterThan(0);
      expect(vnDiacritics.test(viTitle)).toBe(true);
      expect(enTitle).not.toMatch(/[\u2013\u2014]/);
      expect(viTitle).not.toMatch(/[\u2013\u2014]/);
    }

    expect(diacriticVi / totalVi).toBeGreaterThan(0.7);
  });
});
