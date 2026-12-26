// SPDX-License-Identifier: AGPL-3.0-only
// Stage 34 S34-1 tests for /hr/employees Linear-style right-side Employee Peek Drawer (#9514):
// row click, J/K/Enter/Escape keyboard nav, #9330 peek.open Escape unlock, all 6 quick tabs,
// ?action=new Add Sheet open + URL clean, ?employeeId=&tab= deep links, and craft/i18n parity.
import { QueryClientProvider } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HrEmployee, HrEmployeeSummary, LegalEntity } from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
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

const cache = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
}));

const sheetLifecycle = vi.hoisted(() => ({
  mounted: 0,
  unmounted: 0,
  openProps: [] as boolean[],
}));

const routerState = vi.hoisted(() => ({
  replaceCalls: [] as string[],
  resolvedListeners: new Set<() => void>(),
}));

const queryOverrides = vi.hoisted(() => new Map<string, unknown>());

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['hr', 'sign'] }),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>();
  const { createElement: h } = await import('react');
  return {
    ...actual,
    Link: ({ children, to, ...rest }: { children?: ReactNode; to?: string; [k: string]: unknown }) =>
      h('a', { href: to ?? '#', ...rest }, children),
    useNavigate: () => vi.fn(),
    useParams: () => ({ slug: 'acme' }),
    useRouter: () => ({
      subscribe: (eventType: string, fn: () => void) => {
        if (eventType === 'onResolved') routerState.resolvedListeners.add(fn);
        return () => {
          routerState.resolvedListeners.delete(fn);
        };
      },
      history: {
        push: vi.fn(),
        replace: (nextUrl: string) => {
          routerState.replaceCalls.push(nextUrl);
          const qIdx = nextUrl.indexOf('?');
          const hashIdx = nextUrl.indexOf('#');
          const loc = (globalThis as { location?: { pathname?: string; search?: string; hash?: string } }).location;
          if (loc) {
            loc.pathname = qIdx >= 0 ? nextUrl.slice(0, qIdx) : hashIdx >= 0 ? nextUrl.slice(0, hashIdx) : nextUrl;
            loc.search = qIdx >= 0 ? nextUrl.slice(qIdx, hashIdx >= 0 ? hashIdx : undefined) : '';
            loc.hash = hashIdx >= 0 ? nextUrl.slice(hashIdx) : '';
          }
        },
      },
    }),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const queryKey = opts?.input !== undefined ? [...path, opts.input] : path;
            return {
              queryKey,
              queryFn: async () => {
                const overrideKey = JSON.stringify(queryKey);
                if (queryOverrides.has(overrideKey)) return queryOverrides.get(overrideKey);
                const cached = cache.current.getQueryData(queryKey);
                if (cached !== undefined) return cached;
                if (path.join('.') === 'org.apps') return { apps: [] };
                if (path.join('.') === 'hr.probation.preview') return null;
                return [];
              },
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
          employees: { add: vi.fn(), edit: vi.fn(), end: vi.fn(), finalization: vi.fn(), erase: vi.fn(), linkMember: vi.fn() },
          employments: { add: vi.fn() },
          dependents: { add: vi.fn(), end: vi.fn() },
        },
        departments: { add: vi.fn(), edit: vi.fn(), archive: vi.fn(), setManager: vi.fn() },
      },
    },
    queryClient: cache.current,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
    getCurrentOrg: () => 'acme',
  };
});

vi.mock('@ludy/ui/components/sheet', async () => {
  const { createContext, createElement: h, useContext, useEffect } = await import('react');
  const SheetCtx = createContext<{ open: boolean; onOpenChange?: ((open: boolean) => void) | undefined }>({ open: false });
  return {
    Sheet: ({
      open = false,
      onOpenChange,
      children,
    }: {
      open?: boolean | undefined;
      onOpenChange?: ((open: boolean) => void) | undefined;
      children?: ReactNode;
    }) => {
      useEffect(() => {
        sheetLifecycle.mounted += 1;
        return () => {
          sheetLifecycle.unmounted += 1;
        };
      }, []);
      sheetLifecycle.openProps.push(open);
      return h(
        SheetCtx.Provider,
        { value: { open, onOpenChange } },
        h('div', { 'data-slot': 'sheet', 'data-open': open ? 'true' : 'false' }, open ? children : null),
      );
    },
    SheetContent: ({
      children,
      closeLabel,
      side = 'right',
      initialFocus,
      showCloseButton = true,
      ...rest
    }: {
      children?: ReactNode;
      closeLabel: string;
      side?: string | undefined;
      initialFocus?: { current?: HTMLElement | null } | undefined;
      showCloseButton?: boolean | undefined;
      [k: string]: unknown;
    }) => {
      const { open, onOpenChange } = useContext(SheetCtx);
      useEffect(() => {
        if (!open) return;
        const onKeyDown = (event: KeyboardEvent) => {
          if (event.key === 'Escape') onOpenChange?.(false);
        };
        document.addEventListener('keydown', onKeyDown);
        return () => document.removeEventListener('keydown', onKeyDown);
      }, [open, onOpenChange]);
      useEffect(() => {
        if (open) initialFocus?.current?.focus();
      }, [open, initialFocus]);
      return h(
        'section',
        { role: 'dialog', 'data-slot': 'sheet-content', 'data-side': side, 'data-close-label': closeLabel, ...rest },
        children,
        showCloseButton
          ? h(
              'button',
              {
                type: 'button',
                'data-slot': 'sheet-close',
                'aria-label': closeLabel,
                onClick: () => onOpenChange?.(false),
              },
              closeLabel,
            )
          : null,
      );
    },
    SheetHeader: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
      h('header', { 'data-slot': 'sheet-header', ...rest }, children),
    SheetTitle: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
      h('h2', { 'data-slot': 'sheet-title', ...rest }, children),
    SheetDescription: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
      h('p', { 'data-slot': 'sheet-description', ...rest }, children),
    SheetBody: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
      h('div', { 'data-slot': 'sheet-body', ...rest }, children),
    SheetFooter: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
      h('footer', { 'data-slot': 'sheet-footer', ...rest }, children),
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

vi.mock('../src/components/hr-action-feed-panel.tsx', async () => {
  const { createElement: h } = await import('react');
  return { HrActionFeedPanel: () => h('section', { 'data-testid': 'hr-action-feed-panel' }) };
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

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { Detail: ReExportedDetail, HrEmployeesPage } = await import('../src/routes/hr-employees.tsx');
const { Detail: DirectDetail } = await import('../src/components/hr/hr-employee-peek-sheet.tsx');
const { client: mockedClient } = await import('../src/lib/api.ts');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const ENTITY_ID = '00000000-0000-7000-8000-000000000901';
const EMP_1 = '00000000-0000-7000-8000-000000000101';
const EMP_2 = '00000000-0000-7000-8000-000000000102';

const SAMPLE_ENTITY: LegalEntity = {
  id: ENTITY_ID,
  name: 'Công ty TNHH Ludy',
  kind: 'company',
  taxCode: '0100000000',
  parentId: null,
  isDefault: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

function makeSummary(id: string, name: string, title: string): HrEmployeeSummary {
  return {
    id,
    legalEntityId: ENTITY_ID,
    displayName: name,
    departmentId: null,
    departmentName: 'Kỹ thuật',
    jobTitle: title,
    linkedUserId: null,
    linkedMemberName: null,
    status: 'active',
    endedOn: null,
    isForeign: false,
    workPermitExempt: false,
    workPermitExpiresOn: null,
    hasWorkPermitNumber: false,
    hasIdentityNumber: true,
    hasAccountNumber: true,
    contractAlerts: [],
    current: {
      id: `${id.slice(0, -3)}201`,
      effectiveFrom: '2026-10-01',
      contractType: 'fixed_term',
      contractForm: 'written',
      termMonths: 12,
      contractEndOn: '2027-09-30',
      fixedTermSequence: 1,
      probationRoleTier: 'college_or_above',
      probationEndOn: '2026-12-01',
      probationWage: '17000000.00',
      region: 'I',
      baseWage: '20000000.00',
      payFunction: 'admin',
      payBasis: 'monthly',
      hourlyRate: null,
      pieceRate: null,
      scheduledHoursPerDay: null,
      taxResident: true,
    },
  };
}

function makeDetail(summary: HrEmployeeSummary): HrEmployee {
  return {
    ...summary,
    address: 'TP. Hồ Chí Minh',
    identityNumber: '079000000001',
    accountNumber: '190300000001',
    workPermitNumber: null,
    bankCode: 'VCB',
    birthDate: '1995-05-10',
    taxCode: '0100000001',
    insuranceNumber: '7900000001',
    finalizationAuthorizedYears: [],
    erased: false,
    employments: summary.current ? [summary.current] : [],
    dependents: [],
  };
}

const EMP_1_SUMMARY = makeSummary(EMP_1, 'Nguyễn Văn An', 'Kỹ sư phần mềm');
const EMP_2_SUMMARY = makeSummary(EMP_2, 'Trần Thị Bình', 'Quản lý dự án');
const EMP_1_DETAIL = makeDetail(EMP_1_SUMMARY);
const EMP_2_DETAIL = makeDetail(EMP_2_SUMMARY);

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function activeEl(): FakeDomNode | null {
  return (globalThis.document as unknown as { activeElement: FakeDomNode | null }).activeElement;
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 15));
  });
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 60): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

describe('Stage 34 S34-1 Employee Peek Drawer & ?action=new (#9514)', () => {
  const domHarness = createScopedDomHarness();
  let savedLocation: { had: boolean; value: unknown } | null = null;
  let winKeyListeners = new Set<(event: unknown) => void>();

  beforeEach(() => {
    cache.current.clear();
    sheetLifecycle.mounted = 0;
    sheetLifecycle.unmounted = 0;
    sheetLifecycle.openProps = [];
    routerState.replaceCalls = [];
    routerState.resolvedListeners.clear();
    queryOverrides.clear();
    vi.clearAllMocks();
    winKeyListeners = new Set();
    setActiveLocale('vi');
  });

  afterEach(async () => {
    await flushMicrotasks();
    await domHarness.teardownScopedDom();
    if (savedLocation) {
      if (savedLocation.had) {
        (globalThis as { location?: unknown }).location = savedLocation.value;
      } else {
        delete (globalThis as { location?: unknown }).location;
      }
      savedLocation = null;
    }
  });

  async function mountPage(opts: {
    pathname?: string;
    search?: string;
    initialTab?: 'directory' | 'records' | 'approvals' | 'settings';
    employees?: HrEmployeeSummary[];
    deferOrg?: boolean;
  } = {}) {
    if (!savedLocation) {
      savedLocation = {
        had: 'location' in globalThis,
        value: (globalThis as { location?: unknown }).location,
      };
    }
    (globalThis as { location?: { pathname: string; search: string; hash: string } }).location = {
      pathname: opts.pathname ?? '/acme/hr/employees',
      search: opts.search ?? '',
      hash: '',
    };

    const body = domHarness.installScopedDom();
    const doc = globalThis.document as unknown as Record<string, unknown>;
    doc.oninput = null;
    doc.onchange = null;
    doc.querySelectorAll = (selector: string) => body.querySelectorAll(selector);
    doc.querySelector = (selector: string) => body.querySelector(selector);

    const origWinAdd = globalThis.addEventListener as unknown as (
      type: string,
      fn: unknown,
      options?: unknown,
    ) => void;
    const origWinRemove = globalThis.removeEventListener as unknown as (
      type: string,
      fn: unknown,
      options?: unknown,
    ) => void;
    (globalThis as unknown as Record<string, unknown>).addEventListener = (
      type: string,
      fn: unknown,
      options?: unknown,
    ) => {
      if (type === 'keydown' && typeof fn === 'function') {
        winKeyListeners.add(fn as (event: unknown) => void);
      }
      origWinAdd(type, fn, options);
    };
    (globalThis as unknown as Record<string, unknown>).removeEventListener = (
      type: string,
      fn: unknown,
      options?: unknown,
    ) => {
      if (type === 'keydown' && typeof fn === 'function') {
        winKeyListeners.delete(fn as (event: unknown) => void);
      }
      origWinRemove(type, fn, options);
    };

    const employees = opts.employees ?? [EMP_1_SUMMARY, EMP_2_SUMMARY];
    if (!opts.deferOrg) {
      cache.current.setQueryData(['org', 'get'], { orgId: 'org-1', slug: 'acme', role: 'owner', name: 'Công ty TNHH Ludy', members: [] });
    }
    cache.current.setQueryData(['org', 'apps'], { apps: [] });
    cache.current.setQueryData(['legalEntities', 'list'], [SAMPLE_ENTITY]);
    cache.current.setQueryData(['hr', 'departments', 'list', { includeArchived: false }], []);
    cache.current.setQueryData(['hr', 'payroll', 'employees', 'list', { status: 'active', limit: 200 }], employees);
    cache.current.setQueryData(['hr', 'payroll', 'employees', 'get', { employeeId: EMP_1 }], EMP_1_DETAIL);
    cache.current.setQueryData(['hr', 'payroll', 'employees', 'get', { employeeId: EMP_2 }], EMP_2_DETAIL);

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={cache.current}>
          <I18nProvider>
            <HrEmployeesPage initialTab={opts.initialTab ?? 'directory'} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    const dispatchWindowKey = async (key: string) => {
      let defaultPrevented = false;
      const event = {
        type: 'keydown',
        key,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        repeat: false,
        defaultPrevented: false,
        isComposing: false,
        target: activeEl() ?? body,
        preventDefault: () => {
          defaultPrevented = true;
        },
      };
      Object.defineProperty(event, 'defaultPrevented', {
        get: () => defaultPrevented,
      });
      await act(async () => {
        for (const fn of winKeyListeners) fn(event);
      });
    };

    const pressEscape = async () => {
      await act(async () => {
        body.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true, cancelable: true });
      });
      await flushMicrotasks();
    };

    return { body, container, dispatchWindowKey, pressEscape };
  }

  it('re-exports Detail identically from hr-employees.tsx for backward compatibility', () => {
    expect(ReExportedDetail).toBe(DirectDetail);
  });

  it('opens the timeline tab and the job and pay change drawer from the peek sheet (#12520)', async () => {
    const { container } = await mountPage();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-employee-open"]')!);
    });
    await flushMicrotasks();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-employee-peek-tab-timeline"]')!);
    });
    await flushMicrotasks();
    expect(container.querySelector('[data-testid="hr-lifecycle-timeline"]')).toBeTruthy();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-job-pay-change-open"]')!);
    });
    await flushMicrotasks();
    expect(container.querySelector('[data-testid="hr-job-pay-change-drawer"]')).toBeTruthy();
  });

  it('opens the pending and scheduled change queues from the watch links (#12520)', async () => {
    const approvals = await mountPage({ search: '?tab=approvals&section=job_pay_changes' });
    await flushMicrotasks();
    expect(approvals.container.querySelector('[data-testid="hr-job-pay-changes-pending"]')).toBeTruthy();
    await domHarness.teardownScopedDom();
    const directory = await mountPage({ search: '?tab=directory&filter=scheduled_changes' });
    await flushMicrotasks();
    expect(directory.container.querySelector('[data-testid="hr-job-pay-changes-scheduled"]')).toBeTruthy();
    const chip = directory.container.querySelector('[data-testid="hr-filter-chip-scheduled-changes"]');
    expect(chip?.getAttribute('aria-pressed')).toBe('true');
  });

  it('opens Peek Drawer on row click, Enter, and J/K, closes on Escape/Đóng keeping PeekSheet mounted, and enforces #9330 peek.open Escape unlock', async () => {
    const { container, dispatchWindowKey, pressEscape } = await mountPage();

    // PeekSheet stays mounted while closed at rest.
    expect(sheetLifecycle.mounted).toBeGreaterThanOrEqual(1);
    expect(container.querySelector('[data-testid="hr-employee-detail"]')).toBeNull();

    const rows = container.querySelectorAll('[data-testid="hr-employee-row"]');
    expect(rows).toHaveLength(2);
    expect(rows[0]!.getAttribute('data-peek-row')).toBe(EMP_1);
    expect(rows[0]!.getAttribute('tabindex')).toBe('0');
    expect(rows[0]!.getAttribute('data-selected')).toBeNull();

    const openBtn1 = rows[0]!.querySelector('[data-testid="hr-employee-open"]')!;
    expect(openBtn1.getAttribute('data-peek-trigger')).toBe(EMP_1);

    // 1. Click row cell (non-interactive child) opens Peek Sheet for EMP_1.
    const deptCell = rows[0]!.querySelector('[data-testid="hr-employee-dept-cell"]')!;
    await act(async () => {
      clickNode(deptCell);
    });
    await flushMicrotasks();

    let detail = container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-detail"]');
    expect(detail).toBeTruthy();
    expect(detail?.getAttribute('data-side')).toBe('right');
    expect(detail?.textContent).toContain('Nguyễn Văn An');
    expect(rows[0]!.getAttribute('data-selected')).toBe('true');

    // 2. Press J to step to EMP_2; K to step back to EMP_1.
    await dispatchWindowKey('j');
    detail = container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-detail"]');
    expect(detail?.textContent).toContain('Trần Thị Bình');
    expect(rows[1]!.getAttribute('data-selected')).toBe('true');
    expect(rows[0]!.getAttribute('data-selected')).toBeNull();

    await dispatchWindowKey('k');
    detail = container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-detail"]');
    expect(detail?.textContent).toContain('Nguyễn Văn An');
    expect(rows[0]!.getAttribute('data-selected')).toBe('true');

    // 3. Switch to non-default quick tab ('assets'), then press Escape -> closes cleanly & unlocks tabs/filters (#9330).
    await act(async () => {
      clickNode(detail!.querySelector('[data-testid="hr-employee-peek-tab-assets"]')!);
    });
    expect(detail?.querySelector('[data-testid="hr-assets-panel"]')).toBeTruthy();

    await pressEscape();
    await waitUntil(
      () => container.querySelector('[data-testid="hr-employee-detail"]') === null,
      'EMP_1 detail closed on Escape',
    );
    expect(container.querySelector('[data-testid="hr-employee-detail"]')).toBeNull();
    expect(sheetLifecycle.unmounted).toBe(0);
    // data-selected clears on close even though useListPeekNav retains selectedId internally (#9330).
    expect(rows[0]!.getAttribute('data-selected')).toBeNull();
    // Focus restores to EMP_1 trigger or row.
    await waitUntil(
      () => activeEl() === openBtn1 || activeEl() === rows[0],
      'focus restores to EMP_1 trigger or row after Escape',
    );
    expect(activeEl() === openBtn1 || activeEl() === rows[0]).toBe(true);

    // Directory tabs remain completely unlocked after Escape -> switching to approvals prevents J/K directory nav.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-employees-tab-approvals"]')!);
    });
    expect(container.querySelector('[data-testid="hr-employees-tab-approvals"]')?.getAttribute('aria-selected')).toBe('true');
    await dispatchWindowKey('j');
    expect(container.querySelector('[data-testid="hr-employee-detail"]')).toBeNull();

    // Switch back to directory and open row 2 via keyboard Enter (target === currentTarget).
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-employees-tab-directory"]')!);
    });
    const row2 = container.querySelectorAll('[data-testid="hr-employee-row"]')[1]!;
    row2.focus();
    await act(async () => {
      row2.dispatchEvent({ type: 'keydown', key: 'Enter', bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    detail = container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-detail"]');
    expect(detail).toBeTruthy();
    expect(detail?.textContent).toContain('Trần Thị Bình');
    // Quick tab reset back to default "Tổng quan" ('all') after Escape.
    expect(detail?.querySelector('[data-testid="hr-employee-peek-tab-all"]')?.getAttribute('aria-selected')).toBe('true');

    // Close via 'Đóng' close button inside hr-employee-detail.
    const closeBtn = detail!.querySelector('button[aria-label="Đóng"]')!;
    expect(closeBtn).toBeTruthy();
    await act(async () => {
      clickNode(closeBtn);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-employee-detail"]') === null,
      'EMP_2 detail closed via Đóng button',
    );
    expect(container.querySelector('[data-testid="hr-employee-detail"]')).toBeNull();
  });

  it('renders default "Tổng quan" with all E2E selectors immediately and switches across all 5 focused quick tabs', async () => {
    const { container } = await mountPage();

    await act(async () => {
      clickNode(container.querySelectorAll('[data-testid="hr-employee-open"]')[0]!);
    });
    await flushMicrotasks();

    const detail = container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-detail"]')!;
    expect(detail).toBeTruthy();

    // Default "Tổng quan" ('all') tab renders Profile, Terms, and Action Toggles immediately.
    expect(detail.querySelector('[data-testid="hr-employee-peek-tab-all"]')?.getAttribute('aria-selected')).toBe('true');
    for (const tid of [
      'hr-employee-department',
      'hr-employee-job-title',
      'hr-employee-reveal',
      'hr-employee-identity',
      'hr-employee-account',
      'hr-employee-tax',
      'hr-employee-insurance',
      'hr-employee-authorized',
      'hr-terms-row',
      'hr-leave-toggle',
    ]) {
      expect(detail.querySelector(`[data-testid="${tid}"]`), `missing ${tid} on all tab`).toBeTruthy();
    }

    // 1. "Hồ sơ" (profile) -> Profile + HrProbationPanel + HrOffboardingPanel.
    await act(async () => {
      clickNode(detail.querySelector('[data-testid="hr-employee-peek-tab-profile"]')!);
    });
    expect(detail.querySelector('[data-testid="hr-employee-department"]')).toBeTruthy();
    expect(detail.querySelector('[data-testid="hr-probation-panel"]')).toBeTruthy();
    expect(detail.querySelector('[data-testid="hr-offboarding-panel"]')).toBeTruthy();

    // 2. "Hợp đồng" (contracts) -> Terms + HrAddendumPanel + HrProbationPanel.
    await act(async () => {
      clickNode(detail.querySelector('[data-testid="hr-employee-peek-tab-contracts"]')!);
    });
    expect(detail.querySelector('[data-testid="hr-terms-row"]')).toBeTruthy();
    expect(detail.querySelector('[data-testid="hr-addendum-panel"]')).toBeTruthy();
    expect(detail.querySelector('[data-testid="hr-probation-panel"]')).toBeTruthy();

    // 3. "Lương & Phụ cấp" (compensation) -> Pay terms + Add terms + HrAddendumPanel.
    await act(async () => {
      clickNode(detail.querySelector('[data-testid="hr-employee-peek-tab-compensation"]')!);
    });
    expect(detail.querySelector('[data-testid="hr-terms-row"]')).toBeTruthy();
    expect(detail.querySelector('[data-testid="hr-terms-add"]')).toBeTruthy();
    expect(detail.querySelector('[data-testid="hr-addendum-panel"]')).toBeTruthy();

    // 4. "Tài sản" (assets) -> HrAssetsPanel.
    await act(async () => {
      clickNode(detail.querySelector('[data-testid="hr-employee-peek-tab-assets"]')!);
    });
    expect(detail.querySelector('[data-testid="hr-assets-panel"]')).toBeTruthy();

    // 5. "Nghỉ phép" (leave) -> LeaveBalancePanel + SeveranceCalculatorPanel.
    await act(async () => {
      clickNode(detail.querySelector('[data-testid="hr-employee-peek-tab-leave"]')!);
    });
    expect(detail.querySelector('[data-testid="hr-leave-panel"]')).toBeTruthy();
    expect(detail.querySelector('[data-testid="hr-severance-panel"]')).toBeTruthy();
  });

  it('opens Add Employee Sheet on ?action=new and cleans action from URL search while preserving other params', async () => {
    const { container, pressEscape } = await mountPage({ search: '?action=new&focus=probation' });

    const addSheet = container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-form"]');
    expect(addSheet).toBeTruthy();
    expect(addSheet?.getAttribute('data-side')).toBe('right');
    expect(routerState.replaceCalls).toContain('/acme/hr/employees?focus=probation');
    expect((globalThis as { location?: { search: string } }).location?.search).toBe('?focus=probation');

    await pressEscape();
    expect(container.querySelector('[data-testid="hr-employee-form"]')).toBeNull();

    // Navigating via Cmd+K while already on /hr/employees re-opens Add Employee Sheet cleanly.
    (globalThis as unknown as { location: { search: string } }).location.search = '?action=new';
    await act(async () => {
      for (const fn of routerState.resolvedListeners) fn();
    });
    expect(container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-form"]')).toBeTruthy();
    expect((globalThis as { location?: { search: string } }).location?.search).toBe('');
  });

  it('supports ?employeeId=&tab=contracts|probation|offboarding deep links while keeping jobTitle and terms accessible', async () => {
    for (const [tab, panelTestId] of [
      ['contracts', 'hr-addendum-panel'],
      ['probation', 'hr-probation-panel'],
      ['offboarding', 'hr-offboarding-panel'],
    ] as const) {
      await domHarness.teardownScopedDom();
      const { container } = await mountPage({ search: `?employeeId=${EMP_1}&tab=${tab}` });
      await flushMicrotasks();

      const detail = container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-detail"]');
      expect(detail, `missing detail for tab=${tab}`).toBeTruthy();
      expect(detail?.querySelector(`[data-testid="${panelTestId}"]`), `missing ${panelTestId} for tab=${tab}`).toBeTruthy();
      expect(detail?.querySelector('[data-testid="hr-employee-job-title"]'), `missing jobTitle for tab=${tab}`).toBeTruthy();
      expect(detail?.querySelector('[data-testid="hr-terms-row"]'), `missing termsRow for tab=${tab}`).toBeTruthy();
    }
  });

  it('enforces VI/EN i18n parity for hrEmployees.peek and zero craft/coworker regressions', () => {
    const collectStrings = (obj: unknown): string[] => {
      if (typeof obj === 'string') return [obj];
      if (!obj || typeof obj !== 'object') return [];
      return Object.values(obj).flatMap(collectStrings);
    };
    const collectKeys = (obj: Record<string, unknown>, prefix = ''): string[] =>
      Object.entries(obj)
        .flatMap(([k, v]) => {
          const path = prefix ? `${prefix}.${k}` : k;
          return v && typeof v === 'object' ? collectKeys(v as Record<string, unknown>, path) : [path];
        })
        .sort();

    expect(collectKeys(viMessages.hrEmployees.peek)).toEqual(collectKeys(enMessages.hrEmployees.peek));
    for (const text of [...collectStrings(viMessages.hrEmployees.peek), ...collectStrings(enMessages.hrEmployees.peek)]) {
      expect(text.trim().length).toBeGreaterThan(0);
      expect(text).not.toMatch(/[\u2013\u2014<>]/u);
      expect(text.normalize('NFC')).not.toMatch(/Hỏi Ly|assistant|trợ lý|chatbot/i);
    }

    const rootDir = join(import.meta.dirname, '..');
    for (const rel of ['src/routes/hr-employees.tsx', 'src/components/hr/hr-employee-peek-sheet.tsx']) {
      const src = readFileSync(join(rootDir, rel), 'utf8');
      expect(src, rel).not.toContain('text-subtle-foreground');
      expect(src, rel).not.toMatch(/\bTableSkeleton\b/);
      expect(src, rel).not.toMatch(/\bRowsSkeleton\b/);
      expect(src, rel).not.toContain('scroll-fade-x');
      expect(src, rel).not.toContain('animation-timeline');
      expect(src, rel).not.toMatch(/[\u2013\u2014]/u);
    }
  });

  it('keeps Peek Sheet open after ending an employee removes the row from active list and updates header live on PDPL erasure', async () => {
    const { container } = await mountPage();

    await act(async () => {
      clickNode(container.querySelectorAll('[data-testid="hr-employee-row"]')[0]!.querySelector('[data-testid="hr-employee-dept-cell"]')!);
    });
    await flushMicrotasks();

    const endedEmp1: HrEmployee = {
      ...EMP_1_DETAIL,
      status: 'ended',
      endedOn: '2026-12-17',
    };
    const erasedEmp1: HrEmployee = {
      ...endedEmp1,
      erased: true,
      displayName: 'Đã xóa theo yêu cầu',
      departmentId: null,
      departmentName: null,
      jobTitle: null,
      address: null,
      identityNumber: null,
      accountNumber: null,
      bankCode: null,
      birthDate: null,
      taxCode: null,
      insuranceNumber: null,
    };

    vi.mocked(mockedClient.hr.payroll.employees.end).mockImplementationOnce(async () => {
      queryOverrides.set(JSON.stringify(['hr', 'payroll', 'employees', 'list', { status: 'active', limit: 200 }]), [EMP_2_SUMMARY]);
      queryOverrides.set(JSON.stringify(['hr', 'payroll', 'employees', 'get', { employeeId: EMP_1 }]), endedEmp1);
      return { employeeId: EMP_1 };
    });
    vi.mocked(mockedClient.hr.payroll.employees.erase).mockImplementationOnce(async () => {
      queryOverrides.set(JSON.stringify(['hr', 'payroll', 'employees', 'get', { employeeId: EMP_1 }]), erasedEmp1);
      return { employeeId: EMP_1, shreddedKeys: 1, cleared: [], kept: [] };
    });

    const detail = container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-detail"]')!;
    await act(async () => {
      clickNode(detail.querySelector('[data-testid="hr-employee-end"]')!);
    });
    await flushMicrotasks();

    const afterEndDetail = container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-detail"]');
    expect(afterEndDetail).toBeTruthy();
    expect(container.querySelectorAll('[data-testid="hr-employee-row"]')).toHaveLength(1);

    const eraseBtn = afterEndDetail!.querySelector('[data-testid="hr-employee-erase"]');
    expect(eraseBtn).toBeTruthy();
    await act(async () => {
      clickNode(eraseBtn!);
    });
    await act(async () => {
      clickNode(afterEndDetail!.querySelector('[data-testid="hr-employee-erase-confirm"]')!);
    });
    await flushMicrotasks();

    const afterEraseDetail = container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-detail"]');
    expect(afterEraseDetail?.querySelector('[data-testid="hr-employee-erased"]')).toBeTruthy();
    expect(afterEraseDetail?.textContent).toContain('Hồ sơ: Đã xóa theo yêu cầu');
    expect(afterEraseDetail?.textContent).not.toContain('Nguyễn Văn An');
    expect(afterEraseDetail?.textContent).not.toContain('Kỹ sư phần mềm');
    expect(afterEraseDetail?.textContent).not.toContain('Kỹ thuật');

    await act(async () => {
      clickNode(afterEraseDetail!.querySelector('button[aria-label="Đóng"]')!);
    });
    await flushMicrotasks();
    expect(container.querySelector('[data-testid="hr-employee-detail"]')).toBeNull();
  });

  it('does not snap Peek Sheet shut when org.get resolves after employees.list, and resets on genuine org switch', async () => {
    const { container } = await mountPage({ pathname: '/', deferOrg: true });

    await act(async () => {
      clickNode(container.querySelectorAll('[data-testid="hr-employee-open"]')[0]!);
    });
    await flushMicrotasks();
    expect(container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-detail"]')).toBeTruthy();

    await act(async () => {
      cache.current.setQueryData(['org', 'get'], { orgId: 'org-1', slug: 'acme', role: 'owner', name: 'Công ty TNHH Ludy', members: [] });
    });
    await flushMicrotasks();
    expect(container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-detail"]')).toBeTruthy();

    await act(async () => {
      cache.current.setQueryData(['org', 'get'], { orgId: 'org-2', slug: 'beta', role: 'owner', name: 'Công ty Beta', members: [] });
    });
    await flushMicrotasks();
    expect(container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-detail"]')).toBeNull();
  });

  it('dismisses open Peek Sheet cleanly on ?action=new and ignores interactive child clicks on TableRow', async () => {
    const expiringEmp: HrEmployeeSummary = {
      ...EMP_1_SUMMARY,
      contractAlerts: [
        {
          code: 'contract_expiring_soon',
          severity: 'warning',
          targetDate: '2026-12-30',
          daysRemaining: 13,
          message: 'Contract expires soon',
          cite: 'Labor Code 2019 Art. 20',
        },
      ],
    };
    const { container } = await mountPage({ employees: [expiringEmp, EMP_2_SUMMARY] });

    // Clicking interactive hr-employee-quick-renew opens renewal drawer without opening row Peek Sheet.
    const quickRenewBtn = container.querySelector('[data-testid="hr-employee-quick-renew"]')!;
    expect(quickRenewBtn).toBeTruthy();
    await act(async () => {
      clickNode(quickRenewBtn);
    });
    expect(container.querySelector('[data-testid="hr-contract-renewal-drawer"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="hr-employee-detail"]')).toBeNull();

    // Open EMP_2 Peek Sheet, then navigate to ?action=new -> Peek Sheet closes cleanly and Add Sheet opens.
    await act(async () => {
      clickNode(container.querySelectorAll('[data-testid="hr-employee-open"]')[1]!);
    });
    await flushMicrotasks();
    expect(container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-detail"]')).toBeTruthy();

    (globalThis as unknown as { location: { search: string } }).location.search = '?action=new';
    await act(async () => {
      for (const fn of routerState.resolvedListeners) fn();
    });
    await flushMicrotasks();

    expect(container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-detail"]')).toBeNull();
    expect(container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-form"]')).toBeTruthy();
  });

  it('replaces open list Peek selection immediately when navigating via ?employeeId= to an off-list employee', async () => {
    const EMP_3 = '00000000-0000-7000-8000-000000000103';
    const EMP_3_DETAIL: HrEmployee = {
      ...makeDetail(makeSummary(EMP_3, 'Phạm Văn Nghỉ', 'Kế toán trưởng')),
      status: 'ended',
      endedOn: '2026-11-30',
    };

    const { container } = await mountPage();
    cache.current.setQueryData(['hr', 'payroll', 'employees', 'get', { employeeId: EMP_3 }], EMP_3_DETAIL);

    // Open EMP_1 via directory peek first.
    await act(async () => {
      clickNode(container.querySelectorAll('[data-testid="hr-employee-open"]')[0]!);
    });
    await waitUntil(
      () => (container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-detail"]')?.textContent ?? '').includes('Nguyễn Văn An'),
      'EMP_1 detail opens before off-list switch',
    );

    // Navigate on the same page to ?employeeId=EMP_3 (ended / excluded from active rows).
    (globalThis as unknown as { location: { search: string } }).location.search = `?employeeId=${EMP_3}`;
    await act(async () => {
      for (const fn of routerState.resolvedListeners) fn();
    });
    await waitUntil(
      () => (container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-detail"]')?.textContent ?? '').includes('Phạm Văn Nghỉ'),
      'off-list EMP_3 detail replaces EMP_1',
    );

    const detail = container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-detail"]');
    expect(detail?.textContent).toContain('Phạm Văn Nghỉ');
    expect(detail?.textContent).not.toContain('Nguyễn Văn An');
    expect(detail?.querySelector('[data-testid="peek-prev-btn"]')).toBeNull();
    expect(detail?.querySelector('[data-testid="peek-next-btn"]')).toBeNull();

    // Closing off-list employee clears drawer and keeps it closed without snapping back to EMP_1.
    const closeBtn = detail!.querySelector('button[aria-label="Đóng"]')!;
    await act(async () => {
      clickNode(closeBtn);
    });
    await waitUntil(
      () => container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-detail"]') === null,
      'off-list EMP_3 detail closes cleanly',
    );
    expect(container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-detail"]')).toBeNull();
  });
});
