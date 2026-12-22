// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #9271: Add Employee & Bulk Import/Export open in slide-over <Sheet>
// drawers from any tab without disabling header triggers, focus #hr-add-name on open,
// place Employee Directory + Detail above all 6 manager operational queue panels, and scroll/focus
// Detail when opened from a queue panel below.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HrEmployee, HrEmployeeSummary, LegalEntity } from '@ludy/kernel-contract';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const apiSpies = vi.hoisted(() => ({
  addEmployee: vi.fn(),
  ocrAutofill: vi.fn(),
}));

const cache = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
}));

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
    useRouter: () => ({ history: { push: vi.fn() } }),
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
          employees: {
            add: apiSpies.addEmployee,
            edit: vi.fn(),
            end: vi.fn(),
            finalization: vi.fn(),
            erase: vi.fn(),
            ocrAutofill: apiSpies.ocrAutofill,
          },
          employments: { add: vi.fn() },
          dependents: { add: vi.fn(), end: vi.fn() },
        },
        departments: { add: vi.fn(), edit: vi.fn(), archive: vi.fn() },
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
    }) =>
      open
        ? h(SheetCtx.Provider, { value: { open, onOpenChange } }, h('div', { 'data-slot': 'sheet' }, children))
        : null,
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
  return { HrProbationPanel: () => h('section', { 'data-testid': 'hr-probation-panel' }) };
});

vi.mock('../src/components/hr-probation-queue-panel.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    HrProbationQueuePanel: ({ onReviewEmployee }: { onReviewEmployee?: (id: string) => void }) =>
      h(
        'section',
        { 'data-testid': 'hr-probation-queue-panel' },
        h(
          'button',
          {
            type: 'button',
            'data-testid': 'hr-probation-queue-review-btn',
            onClick: () => onReviewEmployee?.('00000000-0000-7000-8000-000000000101'),
          },
          'Review',
        ),
      ),
  };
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
  return {
    HrEmployeeDocumentsWorkspace: () => h('section', { 'data-testid': 'hr-documents-workspace' }),
    HrEmployeeDocumentsPanel: () => null,
  };
});

vi.mock('../src/components/hr-certificates-panels.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    HrCertificatesWorkspace: () => h('section', { 'data-testid': 'hr-certificates-workspace' }),
    HrEmployeeCertificatesPanel: () => null,
  };
});

vi.mock('../src/components/hr-stage6c-panels.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    HrAddendumPanel: () => null,
    HrAssetsLedgerPanel: () => h('section', { 'data-testid': 'hr-assets-ledger' }),
    HrAssetsPanel: () => null,
    HrCareerTimelinePanel: () => null,
    countUnreturnedAssets: () => 0,
  };
});

vi.mock('../src/components/hr-recognition-discipline-panels.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    HrRecognitionDisciplineWorkspace: () => h('section', { 'data-testid': 'hr-recognition-workspace' }),
    HrEmployeeRecognitionDisciplinePanel: () => null,
  };
});

vi.mock('../src/components/hr-appraisal-panels.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    HrAppraisalCyclesPanel: () => h('section', { 'data-testid': 'hr-appraisal-cycles' }),
    HrEmployeeAppraisalPanel: () => null,
  };
});

vi.mock('../src/components/hr-okr-panel.tsx', async () => {
  const { createElement: h } = await import('react');
  return { HrOkrPanel: () => h('section', { 'data-testid': 'hr-okr-panel' }) };
});

vi.mock('../src/components/hr-stage8d-panels.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    HrOffboardingPanel: () => null,
    HrOneOnOnePanel: () => h('section', { 'data-testid': 'hr-one-on-one-panel' }),
    HrPulseAdminPanel: () => h('section', { 'data-testid': 'hr-pulse-admin-panel' }),
  };
});

vi.mock('../src/components/hr-chat-settings-panel.tsx', async () => {
  const { createElement: h } = await import('react');
  return { HrChatSettingsPanel: () => h('section', { 'data-testid': 'hr-chat-settings-panel' }) };
});

vi.mock('../src/components/hr-stage5b-queues.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    HrOnboardingReviewQueue: () => h('section', { 'data-testid': 'hr-onboarding-queue' }),
    HrOvertimeReviewQueue: () => h('section', { 'data-testid': 'hr-overtime-queue' }),
  };
});

vi.mock('../src/components/hr-dependents-cards.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    DependentRequestQueue: () => h('section', { 'data-testid': 'hr-dependent-queue' }),
    childAge18Status: () => null,
  };
});

vi.mock('../src/components/hr-stage6b-cards.tsx', async () => {
  const { createElement: h } = await import('react');
  return { HrStage6bApprovalQueues: () => h('section', { 'data-testid': 'hr-stage6b-queues' }) };
});

vi.mock('../src/components/hr-stage11c-cards.tsx', async () => {
  const { createElement: h } = await import('react');
  return { HrStage11cAdminQueues: () => h('section', { 'data-testid': 'hr-stage11c-queues' }) };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { HrEmployeesPage } = await import('../src/routes/hr-employees.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { currentToasts, dismissToast } = await import('../src/lib/toast.ts');

const EMP_ID = '00000000-0000-7000-8000-000000000101';
const ENTITY_ID = '00000000-0000-7000-8000-000000000901';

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

const SAMPLE_SUMMARY: HrEmployeeSummary = {
  id: EMP_ID,
  legalEntityId: ENTITY_ID,
  displayName: 'Nguyễn Thị Thử Việc',
  departmentId: null,
  departmentName: 'Kế toán',
  jobTitle: 'Kế toán viên',
  linkedUserId: null,
  linkedMemberName: null,
  status: 'active',
  endedOn: null,
  isForeign: false,
  workPermitExempt: false,
  workPermitExpiresOn: null,
  hasWorkPermitNumber: false,
  hasIdentityNumber: false,
  hasAccountNumber: false,
  contractAlerts: [
    {
      code: 'probation_ending_soon',
      severity: 'warning',
      targetDate: '2026-12-20',
      daysRemaining: 4,
      message: 'Probation ends in 4 days.',
      cite: 'Labor Code 2019 Art. 27',
    },
  ],
  current: {
    id: '00000000-0000-7000-8000-000000000201',
    effectiveFrom: '2026-10-20',
    contractType: 'fixed_term',
    contractForm: 'written',
    termMonths: 12,
    contractEndOn: '2027-10-19',
    fixedTermSequence: 1,
    probationRoleTier: 'college_or_above',
    probationEndOn: '2026-12-20',
    probationWage: '15000000.00',
    region: 'I',
    baseWage: '18000000.00',
    payFunction: 'admin',
    payBasis: 'monthly',
    hourlyRate: null,
    pieceRate: null,
    scheduledHoursPerDay: null,
    taxResident: true,
  },
};

const SAMPLE_DETAIL: HrEmployee = {
  ...SAMPLE_SUMMARY,
  address: null,
  identityNumber: null,
  accountNumber: null,
  workPermitNumber: null,
  bankCode: null,
  birthDate: null,
  taxCode: null,
  insuranceNumber: null,
  finalizationAuthorizedYears: [],
  erased: false,
  employments: SAMPLE_SUMMARY.current ? [SAMPLE_SUMMARY.current] : [],
  dependents: [],
};

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

async function typeInto(node: FakeDomNode | null, value: string): Promise<void> {
  expect(node).not.toBeNull();
  await act(async () => {
    if (!node) return;
    if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
    valueSetter.call(node, value);
    node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
  });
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

function activeEl(): FakeDomNode | null {
  return (globalThis.document as unknown as { activeElement: FakeDomNode | null }).activeElement;
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

describe('HR /hr/employees Add Employee Sheet & directory-first layout (#9271)', () => {
  const domHarness = createScopedDomHarness();
  let savedLocation: { had: boolean; value: unknown } | null = null;

  beforeEach(() => {
    cache.current.clear();
    apiSpies.addEmployee.mockReset();
    apiSpies.addEmployee.mockResolvedValue({ employeeId: EMP_ID });
    apiSpies.ocrAutofill.mockReset();
    for (const item of currentToasts()) dismissToast(item.id);
    setActiveLocale('vi');
  });

  afterEach(async () => {
    for (const item of currentToasts()) dismissToast(item.id);
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 15));
    });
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

  async function mountPage(
    initialTab: 'directory' | 'records' | 'approvals' | 'settings' = 'directory',
    employees: HrEmployeeSummary[] = [SAMPLE_SUMMARY],
    members: Array<{ userId: string; displayName: string | null; email: string; role: string }> = [],
    options?: {
      linkSummary?: { totalCount: number; linkedUserIds: string[] } | null;
      departments?: Array<{
        id: string;
        legalEntityId: string;
        name: string;
        code: string | null;
        payFunction: 'admin' | 'sales' | 'production' | 'overhead' | 'construction';
        managerUserId: string | null;
        managerName: string | null;
        archivedAt: string | null;
        activeEmployees: number;
        activeBaseWageTotal: string;
      }>;
    },
  ) {
    if (!savedLocation) {
      savedLocation = {
        had: 'location' in globalThis,
        value: (globalThis as { location?: unknown }).location,
      };
    }
    (globalThis as { location?: { search: string } }).location = { search: '' };
    const body = domHarness.installScopedDom();
    const doc = globalThis.document as unknown as Record<string, unknown>;
    doc.oninput = null;
    doc.onchange = null;
    doc.querySelectorAll = (selector: string) => body.querySelectorAll(selector);
    doc.querySelector = (selector: string) => body.querySelector(selector);
    cache.current.setQueryData(['org', 'get'], { orgId: '00000000-0000-7000-8000-000000000001', role: 'owner', name: 'Công ty TNHH Ludy', members });
    cache.current.setQueryData(['org', 'apps'], { apps: [] });
    cache.current.setQueryData(['legalEntities', 'list'], [SAMPLE_ENTITY]);
    cache.current.setQueryData(['hr', 'departments', 'list', { includeArchived: false }], options?.departments ?? []);
    cache.current.setQueryData(['hr', 'payroll', 'employees', 'list', { status: 'active', limit: 200 }], employees);
    if (options?.linkSummary !== null) {
      cache.current.setQueryData(
        ['hr', 'payroll', 'employees', 'linkSummary'],
        options?.linkSummary ?? {
          totalCount: employees.length,
          linkedUserIds: employees.filter((e) => e.linkedUserId !== null).map((e) => e.linkedUserId as string),
        },
      );
    }
    cache.current.setQueryData(['hr', 'payroll', 'employees', 'get', { employeeId: EMP_ID }], SAMPLE_DETAIL);

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={cache.current}>
          <I18nProvider>
            <HrEmployeesPage initialTab={initialTab} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    return { body, container };
  }

  it('opens Add Employee inside slide-over Sheet from any tab without disabling trigger or switching tabs, focuses #hr-add-name, and closes cleanly on Escape/Cancel', async () => {
    for (const tab of ['directory', 'records', 'approvals', 'settings'] as const) {
      await domHarness.teardownScopedDom();
      const { container } = await mountPage(tab);

      const newBtn = container.querySelector('[data-testid="hr-employee-new"]');
      expect(newBtn).toBeTruthy();
      expect(newBtn?.disabled).toBe(false);

      await act(async () => {
        clickNode(newBtn!);
      });

      const sheetForm = container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-form"]');
      expect(sheetForm).toBeTruthy();
      expect(sheetForm?.getAttribute('data-side')).toBe('right');
      expect(newBtn?.disabled).toBe(false);

      // Tab selection stays on the current tab while Sheet is open.
      const activeTabTrigger = container.querySelector(`[data-testid="hr-employees-tab-${tab}"]`);
      expect(activeTabTrigger?.getAttribute('aria-selected')).toBe('true');

      // Auto-focus lands on #hr-add-name inside the Sheet and keeps existing input IDs/testids.
      expect(activeEl()?.id).toBe('hr-add-name');
      expect(sheetForm?.querySelector('#hr-add-name')).toBeTruthy();
      expect(sheetForm?.querySelector('[data-testid="hr-add-department"]')).toBeTruthy();
      expect(sheetForm?.querySelector('[data-testid="hr-add-job-title"]')).toBeTruthy();
      expect(sheetForm?.querySelector('[data-testid="hr-add-is-foreign"]')).toBeTruthy();
      expect(sheetForm?.querySelector('[data-testid="hr-employee-save"]')).toBeTruthy();

      // Typing dirty state and dismissing via Escape closes and resets state when reopened.
      await typeInto(sheetForm!.querySelector('#hr-add-name'), 'Người Nháp');
      expect(sheetForm?.querySelector('#hr-add-name')?.value).toBe('Người Nháp');

      await act(async () => {
        (globalThis.document as unknown as { body: FakeDomNode }).body.dispatchEvent({
          type: 'keydown',
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        });
      });

      expect(container.querySelector('[data-testid="hr-employee-form"]')).toBeNull();
      expect(activeTabTrigger?.getAttribute('aria-selected')).toBe('true');

      // Reopen and verify Cancel button closes and form starts fresh.
      await act(async () => {
        clickNode(newBtn!);
      });
      const reopened = container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-form"]');
      expect(reopened).toBeTruthy();
      expect(reopened?.querySelector('#hr-add-name')?.value).toBe('');

      const cancelBtn = reopened!.querySelector('[data-testid="hr-employee-cancel"]');
      expect(cancelBtn).toBeTruthy();
      await act(async () => {
        clickNode(cancelBtn!);
      });
      expect(container.querySelector('[data-testid="hr-employee-form"]')).toBeNull();
    }
  });

  it('saves new employee from Settings tab, emits success toast, closes Sheet, and reveals directory tab', async () => {
    const { container } = await mountPage('settings');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-employee-new"]')!);
    });
    const sheetForm = container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-form"]')!;
    await typeInto(sheetForm.querySelector('#hr-add-name'), 'Trần Văn Mới');
    await typeInto(sheetForm.querySelector('#hr-add-wage'), '18000000');

    expect(sheetForm.querySelector('[data-testid="hr-employee-save"]')?.disabled).toBe(false);

    const formEl = sheetForm.querySelector('#hr-add-employee-form')!;
    await act(async () => {
      formEl.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await waitUntil(
      () =>
        apiSpies.addEmployee.mock.calls.length === 1 &&
        container.querySelector('[data-testid="hr-employee-form"]') === null,
      'employee add mutation and Sheet close',
    );

    expect(apiSpies.addEmployee).toHaveBeenCalledTimes(1);
    expect(apiSpies.addEmployee).toHaveBeenCalledWith(
      expect.objectContaining({
        displayName: 'Trần Văn Mới',
      }),
    );
    expect(container.querySelector('[data-testid="hr-employee-form"]')).toBeNull();
    expect(container.querySelector('[data-testid="hr-employees-tab-directory"]')?.getAttribute('aria-selected')).toBe('true');
    expect(currentToasts().some((item) => item.tone === 'success' && item.message === viMessages.hrEmployees.createdToast.replace('{name}', 'Trần Văn Mới'))).toBe(true);
  });

  it('opens Bulk Import/Export inside slide-over Sheet from any tab without disabling trigger', async () => {
    const { container } = await mountPage('records');
    const bulkBtn = container.querySelector('[data-testid="hr-employee-bulk"]');
    expect(bulkBtn).toBeTruthy();
    expect(bulkBtn?.disabled).toBe(false);

    await act(async () => {
      clickNode(bulkBtn!);
    });

    const bulkSheet = container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-bulk-modal"]');
    expect(bulkSheet).toBeTruthy();
    expect(bulkBtn?.disabled).toBe(false);
    expect(container.querySelector('[data-testid="hr-employees-tab-records"]')?.getAttribute('aria-selected')).toBe('true');

    await act(async () => {
      clickNode(bulkSheet!.querySelector('[data-testid="hr-bulk-close"]')!);
    });
    expect(container.querySelector('[data-testid="hr-employee-bulk-modal"]')).toBeNull();
  });

  it('renders Employee Directory (focus banner + table / empty CTA) above all 6 manager operational queue panels and scrolls/focuses Detail when opened from below', async () => {
    // 1. Empty state CTA opens Add Employee Sheet.
    const emptyMount = await mountPage('directory', []);
    const emptyNewBtn = emptyMount.container.querySelector('[data-testid="hr-employee-empty-new"]');
    expect(emptyNewBtn).toBeTruthy();
    await act(async () => {
      clickNode(emptyNewBtn!);
    });
    expect(emptyMount.container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-form"]')).toBeTruthy();
    await domHarness.teardownScopedDom();

    // 2. Populated directory sits BEFORE all 6 manager operational panels in DOM order.
    const { container } = await mountPage('directory', [SAMPLE_SUMMARY]);
    const focusBanner = container.querySelector('[data-testid="hr-employees-focus-banner"]')!;
    const tableCard = container.querySelector('[data-testid="hr-employees-table-card"]')!;
    const queuePanels = [
      'hr-action-feed-panel',
      'hr-probation-queue-panel',
      'hr-contract-lifecycle-panel',
      'hr-contract-conversion-hub-panel',
      'hr-offboarding-pack-card',
      'hr-offboarding-hub-panel',
    ].map((id) => container.querySelector(`[data-testid="${id}"]`)!);

    expect(focusBanner).toBeTruthy();
    expect(tableCard).toBeTruthy();
    expect(focusBanner.compareDocumentPosition(tableCard) & FakeDomNode.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    for (const panel of queuePanels) {
      expect(panel).toBeTruthy();
      expect(tableCard.compareDocumentPosition(panel) & FakeDomNode.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }

    // 3. Opening Detail from a panel below opens the right-side Peek Sheet with the Probation panel visible and closes cleanly on Escape.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-probation-queue-review-btn"]')!);
    });
    await waitUntil(
      () => container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-detail"]') !== null,
      'right-side employee peek sheet open',
    );

    const detailSheet = container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-detail"]')!;
    expect(detailSheet).toBeTruthy();
    expect(detailSheet.getAttribute('data-side')).toBe('right');
    expect(detailSheet.textContent).toContain(SAMPLE_DETAIL.displayName);
    expect(detailSheet.querySelector('[data-testid="hr-probation-panel"]')).toBeTruthy();
    expect(detailSheet.querySelector('[data-testid="hr-employee-job-title"]')).toBeTruthy();
    expect(detailSheet.querySelector('[data-testid="hr-terms-row"]')).toBeTruthy();

    await act(async () => {
      (globalThis.document as unknown as { body: FakeDomNode }).body.dispatchEvent({
        type: 'keydown',
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
    });
    await waitUntil(
      () => container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-detail"]') === null,
      'right-side employee peek sheet close',
    );
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 15));
    });
    expect(container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-detail"]')).toBeNull();
  });

  it('links an org member in AddForm (auto-filling name and sending userId) and omits userId when unlinked (#11743)', async () => {
    const memberA = {
      userId: '00000000-0000-7000-8000-000000000701',
      displayName: 'Lê Minh Khôi',
      email: 'khoi@example.com',
      role: 'member',
    };
    const memberViewer = {
      userId: '00000000-0000-7000-8000-000000000702',
      displayName: 'Người Xem',
      email: 'viewer@example.com',
      role: 'viewer',
    };
    const { container } = await mountPage('directory', [SAMPLE_SUMMARY], [memberA, memberViewer]);

    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-employee-new"]')!);
    });
    const sheetForm = container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-form"]')!;
    const memberSelect = sheetForm.querySelector('[data-testid="hr-add-linked-member"]')!;
    expect(memberSelect).toBeTruthy();
    // Viewer must not appear as a linkable member option.
    expect(memberSelect.textContent).toContain('Lê Minh Khôi');
    expect(memberSelect.textContent).not.toContain('Người Xem');

    // Selecting memberA auto-fills #hr-add-name and submits userId.
    await act(async () => {
      valueSetter.call(memberSelect, memberA.userId);
      memberSelect.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
    expect(sheetForm.querySelector('#hr-add-name')?.value).toBe('Lê Minh Khôi');
    await typeInto(sheetForm.querySelector('#hr-add-wage'), '16000000');

    await act(async () => {
      sheetForm.querySelector('#hr-add-employee-form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await waitUntil(() => apiSpies.addEmployee.mock.calls.length === 1, 'add employee with linked member');
    expect(apiSpies.addEmployee).toHaveBeenCalledWith(
      expect.objectContaining({
        displayName: 'Lê Minh Khôi',
        userId: memberA.userId,
      }),
    );

    // Reopen without picking a member -> submits without userId.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-employee-new"]')!);
    });
    const secondSheet = container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-form"]')!;
    await typeInto(secondSheet.querySelector('#hr-add-name'), 'Nhân Viên Không Tài Khoản');
    await typeInto(secondSheet.querySelector('#hr-add-wage'), '12000000');
    await act(async () => {
      secondSheet.querySelector('#hr-add-employee-form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await waitUntil(() => apiSpies.addEmployee.mock.calls.length === 2, 'add unlinked employee');
    const secondPayload = apiSpies.addEmployee.mock.calls[1]?.[0] as Record<string, unknown>;
    expect(secondPayload.displayName).toBe('Nhân Viên Không Tài Khoản');
    expect('userId' in secondPayload).toBe(false);
  });

  it('shows unlinked org members quick-add banner and opens AddForm pre-selected with that member (#11743)', async () => {
    const memberA = {
      userId: '00000000-0000-7000-8000-000000000711',
      displayName: 'Phạm Thu Hà',
      email: 'ha@example.com',
      role: 'admin',
    };
    const { container } = await mountPage('directory', [], [memberA]);

    const banner = container.querySelector('[data-testid="hr-unlinked-members-banner"]');
    expect(banner).toBeTruthy();
    const quickBtn = container.querySelector(`[data-testid="hr-quick-add-member-${memberA.userId}"]`)!;
    expect(quickBtn).toBeTruthy();

    await act(async () => {
      clickNode(quickBtn);
    });
    const sheetForm = container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-form"]')!;
    expect(sheetForm).toBeTruthy();
    expect(sheetForm.querySelector('[data-testid="hr-add-linked-member"]')?.value).toBe(memberA.userId);
    expect(sheetForm.querySelector('#hr-add-name')?.value).toBe('Phạm Thu Hà');
  });

  it('hides all-zero StatStrip and operational queue panels on true 0-employee empty state while keeping primary + bulk CTAs, and shows them once populated (#11743)', async () => {
    const emptyMount = await mountPage('directory', []);
    expect(emptyMount.container.querySelector('[data-testid="hr-employees-stat-strip"]')).toBeNull();
    expect(emptyMount.container.querySelector('[data-testid="hr-action-feed-panel"]')).toBeNull();
    expect(emptyMount.container.querySelector('[data-testid="hr-probation-queue-panel"]')).toBeNull();
    expect(emptyMount.container.querySelector('[data-testid="hr-contract-lifecycle-panel"]')).toBeNull();
    expect(emptyMount.container.querySelector('[data-testid="hr-contract-conversion-hub-panel"]')).toBeNull();
    expect(emptyMount.container.querySelector('[data-testid="hr-offboarding-pack-card"]')).toBeNull();
    expect(emptyMount.container.querySelector('[data-testid="hr-offboarding-hub-panel"]')).toBeNull();
    expect(emptyMount.container.querySelector('[data-testid="hr-team-directory-panel"]')).toBeNull();
    expect(emptyMount.container.querySelector('[data-testid="hr-employee-empty-new"]')).toBeTruthy();
    expect(emptyMount.container.querySelector('[data-testid="hr-employee-empty-bulk"]')).toBeTruthy();
    await domHarness.teardownScopedDom();

    const populatedMount = await mountPage('directory', [SAMPLE_SUMMARY]);
    expect(populatedMount.container.querySelector('[data-testid="hr-employees-stat-strip"]')).toBeTruthy();
    expect(populatedMount.container.querySelector('[data-testid="hr-action-feed-panel"]')).toBeTruthy();
  });

  it('renders Tier-2 details collapsed by default in AddForm and auto-opens on Tier-2 validation failure or OCR draft apply (#11743)', async () => {
    apiSpies.ocrAutofill.mockResolvedValue({
      available: true,
      draft: {
        documentKind: 'cccd',
        format: 'qr',
        detectedFieldCount: 2,
        displayName: 'Nguyễn Văn OCR',
        idNumber: '079091001234',
        birthDate: '1991-05-20',
        address: null,
        socialInsuranceNo: null,
      },
    });
    const { container } = await mountPage('directory', [SAMPLE_SUMMARY]);

    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-employee-new"]')!);
    });
    const sheetForm = container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-form"]')!;
    const details = sheetForm.querySelector('[data-testid="hr-add-more-details"]')!;
    const detailsTrigger = details.querySelector('[data-slot="collapsible-trigger"]')!;
    expect(details).toBeTruthy();
    expect(detailsTrigger.getAttribute('aria-expanded')).toBe('false');
    expect(sheetForm.querySelector('[data-testid="hr-add-payroll-defaults"]')).toBeTruthy();
    expect(sheetForm.querySelector('[data-testid="hr-bank-combobox-trigger"]')).toBeTruthy();

    // Trigger Tier-2 validation failure on #hr-add-tax -> auto-opens details.
    await typeInto(sheetForm.querySelector('#hr-add-name'), 'Trần Kiểm Tra');
    await typeInto(sheetForm.querySelector('#hr-add-wage'), '15000000');
    await typeInto(sheetForm.querySelector('#hr-add-tax'), '123');
    await act(async () => {
      sheetForm.querySelector('#hr-add-employee-form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    expect(detailsTrigger.getAttribute('aria-expanded')).toBe('true');
    expect(apiSpies.addEmployee).not.toHaveBeenCalled();

    // Close and reopen fresh to verify OCR draft apply also auto-opens Tier 2.
    await act(async () => {
      clickNode(sheetForm.querySelector('[data-testid="hr-employee-cancel"]')!);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-employee-new"]')!);
    });
    const freshSheet = container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-form"]')!;
    const freshDetails = freshSheet.querySelector('[data-testid="hr-add-more-details"]')!;
    const freshTrigger = freshDetails.querySelector('[data-slot="collapsible-trigger"]')!;
    expect(freshTrigger.getAttribute('aria-expanded')).toBe('false');

    const fileInput = freshSheet.querySelector('[data-testid="hr-id-ocr-input"]')! as unknown as FakeDomNode & { files?: unknown[] };
    fileInput.files = [
      {
        name: 'cccd.png',
        type: 'image/png',
        size: 16,
        arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
      },
    ];
    await act(async () => {
      fileInput.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
    await waitUntil(() => freshSheet.querySelector('[data-testid="hr-id-ocr-apply"]') !== null, 'OCR draft apply button');
    await act(async () => {
      clickNode(freshSheet.querySelector('[data-testid="hr-id-ocr-apply"]')!);
    });
    expect(freshTrigger.getAttribute('aria-expanded')).toBe('true');
    expect(freshSheet.querySelector('#hr-add-name')?.value).toBe('Nguyễn Văn OCR');
    expect(freshSheet.querySelector('#hr-add-identity')?.value).toBe('079091001234');
  });

  it('excludes members linked to ended employees and keeps offboarding panels visible when only ended employees exist (#11743)', async () => {
    const endedMember = {
      userId: '00000000-0000-7000-8000-000000000721',
      displayName: 'Nguyễn Đã Nghỉ',
      email: 'ended@example.com',
      role: 'member',
    };
    const freeMember = {
      userId: '00000000-0000-7000-8000-000000000722',
      displayName: 'Trần Chưa Gắn',
      email: 'free@example.com',
      role: 'member',
    };
    // Active directory list is empty, but server linkSummary shows 1 ended employee still holding endedMember.userId.
    const { container } = await mountPage('directory', [], [endedMember, freeMember], {
      linkSummary: { totalCount: 1, linkedUserIds: [endedMember.userId] },
    });

    // Not true 0-employee org: StatStrip and offboarding panels remain visible.
    expect(container.querySelector('[data-testid="hr-employees-stat-strip"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="hr-offboarding-pack-card"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="hr-offboarding-hub-panel"]')).toBeTruthy();

    // Ended member must NOT appear in quick-add banner or AddForm member picker; free member DOES appear.
    expect(container.querySelector(`[data-testid="hr-quick-add-member-${endedMember.userId}"]`)).toBeNull();
    expect(container.querySelector(`[data-testid="hr-quick-add-member-${freeMember.userId}"]`)).toBeTruthy();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-employee-new"]')!);
    });
    const sheetForm = container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-form"]')!;
    const memberSelect = sheetForm.querySelector('[data-testid="hr-add-linked-member"]')!;
    expect(memberSelect.textContent).toContain('Trần Chưa Gắn');
    expect(memberSelect.textContent).not.toContain('Nguyễn Đã Nghỉ');
  });

  it('excludes already-linked members from other departments when opening AddForm with a department filter active (#11743)', async () => {
    const deptAId = '00000000-0000-7000-8000-000000000801';
    const linkedOtherDept = {
      userId: '00000000-0000-7000-8000-000000000731',
      displayName: 'Lê Phòng Khác',
      email: 'other@example.com',
      role: 'member',
    };
    const freeMember = {
      userId: '00000000-0000-7000-8000-000000000732',
      displayName: 'Võ Mới Vào',
      email: 'newcomer@example.com',
      role: 'member',
    };
    const { container } = await mountPage('directory', [SAMPLE_SUMMARY], [linkedOtherDept, freeMember], {
      departments: [
        {
          id: deptAId,
          legalEntityId: ENTITY_ID,
          name: 'Kinh doanh',
          code: 'KD',
          payFunction: 'sales',
          managerUserId: null,
          managerName: null,
          archivedAt: null,
          activeEmployees: 0,
          activeBaseWageTotal: '0',
        },
      ],
      linkSummary: { totalCount: 2, linkedUserIds: [linkedOtherDept.userId] },
    });

    const deptFilter = container.querySelector('[data-testid="hr-employee-dept-filter"]')!;
    await act(async () => {
      valueSetter.call(deptFilter, deptAId);
      deptFilter.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });

    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-employee-new"]')!);
    });
    const sheetForm = container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-form"]')!;
    const memberSelect = sheetForm.querySelector('[data-testid="hr-add-linked-member"]')!;
    expect(memberSelect.textContent).toContain('Võ Mới Vào');
    expect(memberSelect.textContent).not.toContain('Lê Phòng Khác');
  });

  it('clears stale linkedUserId after 409 HR_MEMBER_ALREADY_LINKED + linkSummary refetch so retry submits unlinked cleanly (#11743)', async () => {
    const racedMember = {
      userId: '00000000-0000-7000-8000-000000000741',
      displayName: 'Đặng Tranh Chấp',
      email: 'race@example.com',
      role: 'member',
    };
    const otherMember = {
      userId: '00000000-0000-7000-8000-000000000742',
      displayName: 'Bùi Còn Trống',
      email: 'open@example.com',
      role: 'member',
    };
    const { container } = await mountPage('directory', [SAMPLE_SUMMARY], [racedMember, otherMember], {
      linkSummary: { totalCount: 1, linkedUserIds: [] },
    });

    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-employee-new"]')!);
    });
    const sheetForm = container.querySelector('[data-slot="sheet-content"][data-testid="hr-employee-form"]')!;
    const memberSelect = sheetForm.querySelector('[data-testid="hr-add-linked-member"]')!;
    await act(async () => {
      valueSetter.call(memberSelect, racedMember.userId);
      memberSelect.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
    expect(sheetForm.querySelector('#hr-add-name')?.value).toBe('Đặng Tranh Chấp');
    await typeInto(sheetForm.querySelector('#hr-add-wage'), '17000000');

    // First submit sends racedMember.userId, fails with 409 HR_MEMBER_ALREADY_LINKED, and server linkSummary now marks racedMember as linked.
    apiSpies.addEmployee.mockImplementationOnce(async () => {
      cache.current.setQueryData(['hr', 'payroll', 'employees', 'linkSummary'], {
        totalCount: 2,
        linkedUserIds: [racedMember.userId],
      });
      throw Object.assign(new Error('Thành viên này đã được liên kết với một hồ sơ nhân viên khác'), {
        code: 'HR_MEMBER_ALREADY_LINKED',
        status: 409,
      });
    });
    await act(async () => {
      sheetForm.querySelector('#hr-add-employee-form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await waitUntil(
      () => {
        const sel = sheetForm.querySelector('[data-testid="hr-add-linked-member"]');
        return (
          apiSpies.addEmployee.mock.calls.length === 1 &&
          sel !== null &&
          !sel.options.some((opt) => opt.value === racedMember.userId)
        );
      },
      '409 clears stale linked member selection',
    );
    const firstPayload = apiSpies.addEmployee.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(firstPayload.userId).toBe(racedMember.userId);
    const updatedSelect = sheetForm.querySelector('[data-testid="hr-add-linked-member"]')!;
    expect(updatedSelect.options[updatedSelect.selectedIndex]?.value ?? '').toBe('');
    expect(sheetForm.querySelector('#hr-add-name')?.value).toBe('Đặng Tranh Chấp');
    expect(updatedSelect.textContent).not.toContain('Đặng Tranh Chấp');

    // Retrying submit succeeds without sending the stale userId.
    apiSpies.addEmployee.mockResolvedValueOnce({ employeeId: EMP_ID });
    await act(async () => {
      sheetForm.querySelector('#hr-add-employee-form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await waitUntil(
      () =>
        apiSpies.addEmployee.mock.calls.length === 2 &&
        container.querySelector('[data-testid="hr-employee-form"]') === null,
      'retry submit succeeds without stale userId',
    );
    const retryPayload = apiSpies.addEmployee.mock.calls[1]?.[0] as Record<string, unknown>;
    expect(retryPayload.displayName).toBe('Đặng Tranh Chấp');
    expect('userId' in retryPayload).toBe(false);
  });
});
