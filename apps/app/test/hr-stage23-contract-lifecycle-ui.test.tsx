// SPDX-License-Identifier: AGPL-3.0-only
// SSR, i18n, and hookDriver tests for Stage 23 Contract Lifecycle Queue Panel,
// SME Addendum Template 1-click selector, and ?employeeId=<uuid>&tab=contracts deep link (#8478).
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HR_CONTRACT_LIFECYCLE_MILESTONES,
  HR_SME_ADDENDUM_TEMPLATE_KEYS,
  HR_SME_ADDENDUM_TEMPLATES,
  formatHrChatNotificationText,
  type HrContractLifecycleQueueView,
  type HrEmployee,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { describeError } from '../src/lib/errors.ts';
import { translatorFor } from '../src/i18n/runtime.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));
const sendRemindersMock = vi.hoisted(() => vi.fn());
const hookDriver = vi.hoisted(() => ({
  inTargetComponent: false,
  states: [] as unknown[],
  stateCursor: 0,
  mutations: [] as Array<{ isPending: boolean; error: unknown; variables: unknown; inFlight: Promise<void> | null }>,
  mutationCursor: 0,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    to,
    params,
    ...rest
  }: {
    children?: ReactNode;
    to?: string;
    params?: Record<string, string>;
  }) => {
    const href = (to ?? '#').replace(/\$(\w+)/g, (_m, k: string) => params?.[k] ?? '');
    return createElement('a', { href, ...rest }, children);
  },
  useNavigate: () => vi.fn(),
  useParams: () => ({ slug: 'acme' }),
  useRouter: () => ({ history: { push: vi.fn() } }),
}));

vi.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? createElement('div', { 'data-slot': 'sheet' }, children) : null,
  SheetContent: ({ closeLabel, children, ...rest }: { closeLabel?: string; children?: ReactNode; [k: string]: unknown }) =>
    createElement('section', { 'data-slot': 'sheet-content', 'aria-label': closeLabel, ...rest }, children),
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
            queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    client: {
      hr: {
        contract: {
          sendLifecycleReminders: sendRemindersMock,
        },
        addendum: {
          check: vi.fn(),
          create: vi.fn(),
          issue: vi.fn(),
          void: vi.fn(),
          pdf: vi.fn(),
        },
      },
    },
    clientForOrg: () => ({}),
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    resetStepUp: vi.fn(),
    STEP_UP_REQUIRED_EVENT: 'ludy:stepup',
    uploadFiles: vi.fn(),
    orpc: node([]),
    queryClient: cache.current,
  };
});

const { HrContractLifecyclePanel } = await import('../src/components/hr-contract-lifecycle-panel.tsx');
const { HrAddendumPanel } = await import('../src/components/hr-stage6c-panels.tsx');
const { HrEmployeesPage } = await import('../src/routes/hr-employees.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const ENTITY_ID = '00000000-0000-7000-8000-000000000951';
const EMP_EXPIRED = '00000000-0000-7000-8000-000000000201';
const EMP_EXPIRING = '00000000-0000-7000-8000-000000000202';
const EMP_ADDENDUM = '00000000-0000-7000-8000-000000000203';
const TERM_ID = '00000000-0000-7000-8000-000000000301';

function sampleQueue(over: Partial<HrContractLifecycleQueueView> = {}): HrContractLifecycleQueueView {
  return {
    totalPending: 3,
    fixedTermExpiredCount: 1,
    fixedTermExpiringCount: 1,
    addendumPendingCount: 1,
    mustConvertCount: 1,
    adminChannelReady: true,
    items: [
      {
        employeeId: EMP_EXPIRED,
        employeeCode: 'NV-00000201',
        displayName: 'Nguyễn Quá Hạn HĐ',
        legalEntityId: ENTITY_ID,
        departmentId: '00000000-0000-7000-8000-000000000401',
        departmentName: 'Kế toán',
        employmentId: TERM_ID,
        contractType: 'fixed_term',
        contractEndOn: '2026-10-05',
        consecutiveFixedTermCount: 2,
        mustConvertToIndefinite: true,
        milestone: 'fixed_term_expired',
        daysDelta: -5,
        addendumId: null,
        addendumNumber: null,
        managerUserId: '00000000-0000-7000-8000-000000000501',
        hasManagerChatOptIn: true,
      },
      {
        employeeId: EMP_EXPIRING,
        employeeCode: 'NV-00000202',
        displayName: 'Trần Sắp Hết Hạn',
        legalEntityId: ENTITY_ID,
        departmentId: '00000000-0000-7000-8000-000000000402',
        departmentName: 'Kinh doanh',
        employmentId: '00000000-0000-7000-8000-000000000302',
        contractType: 'fixed_term',
        contractEndOn: '2026-10-25',
        consecutiveFixedTermCount: 1,
        mustConvertToIndefinite: false,
        milestone: 'fixed_term_expiring',
        daysDelta: 15,
        addendumId: null,
        addendumNumber: null,
        managerUserId: null,
        hasManagerChatOptIn: false,
      },
      {
        employeeId: EMP_ADDENDUM,
        employeeCode: 'NV-00000203',
        displayName: 'Lê Phụ Lục Nháp',
        legalEntityId: ENTITY_ID,
        departmentId: null,
        departmentName: null,
        employmentId: '00000000-0000-7000-8000-000000000303',
        contractType: 'indefinite',
        contractEndOn: null,
        consecutiveFixedTermCount: 0,
        mustConvertToIndefinite: false,
        milestone: 'addendum_pending',
        daysDelta: 2,
        addendumId: '00000000-0000-7000-8000-000000000601',
        addendumNumber: 'PL-LUONG-01',
        managerUserId: null,
        hasManagerChatOptIn: false,
      },
    ],
    ...over,
  };
}

function sampleEmployee(id = EMP_EXPIRED): HrEmployee {
  return {
    id,
    legalEntityId: ENTITY_ID,
    departmentId: null,
    departmentName: 'Kế toán',
    linkedUserId: null,
    linkedMemberName: null,
    displayName: 'Nguyễn Quá Hạn HĐ',
    jobTitle: 'Kế toán viên',
    phone: null,
    address: null,
    identityNumber: null,
    accountNumber: null,
    workPermitNumber: null,
    bankCode: null,
    birthDate: null,
    taxCode: null,
    insuranceNumber: null,
    isForeign: false,
    workPermitExempt: false,
    workPermitExpiresOn: null,
    hasWorkPermitNumber: false,
    hasIdentityNumber: false,
    hasAccountNumber: false,
    status: 'active',
    endedOn: null,
    erased: false,
    finalizationAuthorizedYears: [],
    current: {
      id: TERM_ID,
      effectiveFrom: '2025-10-06',
      contractType: 'fixed_term',
      contractForm: 'electronic',
      termMonths: 12,
      contractEndOn: '2026-10-05',
      fixedTermSequence: 2,
      probationRoleTier: null,
      probationEndOn: null,
      probationWage: null,
      region: 'I',
      baseWage: '15000000',
      payFunction: 'admin',
      payBasis: 'monthly',
      hourlyRate: null,
      pieceRate: null,
      scheduledHoursPerDay: null,
      taxResident: true,
    },
    contractAlerts: [],
    employments: [
      {
        id: TERM_ID,
        effectiveFrom: '2025-10-06',
        contractType: 'fixed_term',
        contractForm: 'electronic',
        termMonths: 12,
        contractEndOn: '2026-10-05',
        fixedTermSequence: 2,
        probationRoleTier: null,
        probationEndOn: null,
        probationWage: null,
        region: 'I',
        baseWage: '15000000',
        payFunction: 'admin',
        payBasis: 'monthly',
        hourlyRate: null,
        pieceRate: null,
        scheduledHoursPerDay: null,
        taxResident: true,
      },
    ],
    dependents: [],
  };
}

function findByTestId(
  node: ReactNode,
  testId: string,
): ReactElement<Record<string, unknown>> | null {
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

describe('HR Stage 23 Contract Lifecycle Queue, SME Addendum Templates & Deep-Link UI (#8478)', () => {
  beforeEach(() => {
    hookDriver.inTargetComponent = false;
    hookDriver.states = [];
    hookDriver.stateCursor = 0;
    hookDriver.mutations = [];
    hookDriver.mutationCursor = 0;
    cache.current.clear();
    sendRemindersMock.mockReset();
    vi.unstubAllGlobals();
  });

  it('has complete VI/EN translations, SME addendum templates, command keys, error codes, and chat text without em/en dashes or < >', () => {
    expect(HR_SME_ADDENDUM_TEMPLATES).toHaveLength(4);
    expect(HR_SME_ADDENDUM_TEMPLATES.map((tpl) => tpl.templateKey)).toEqual([...HR_SME_ADDENDUM_TEMPLATE_KEYS]);
    for (const tpl of HR_SME_ADDENDUM_TEMPLATES) {
      expect(tpl.vi.title.length).toBeGreaterThan(0);
      expect(tpl.vi.changeSummary.length).toBeGreaterThan(0);
      expect(tpl.vi.defaultAddendumPrefix.length).toBeGreaterThan(0);
      expect(tpl.en.title.length).toBeGreaterThan(0);
      expect(tpl.en.changeSummary.length).toBeGreaterThan(0);
      expect(tpl.en.defaultAddendumPrefix.length).toBeGreaterThan(0);
      expect(JSON.stringify(tpl)).not.toMatch(/[\u2013\u2014]/);
    }

    expect(HR_CONTRACT_LIFECYCLE_MILESTONES).toEqual([
      'fixed_term_expired',
      'fixed_term_expiring',
      'addendum_pending',
    ]);

    expect(Object.keys(viMessages.hrEmployees.contractLifecycle).sort()).toEqual(
      Object.keys(en.hrEmployees.contractLifecycle).sort(),
    );
    expect(Object.keys(viMessages.hrEmployees.addendum).sort()).toEqual(
      Object.keys(en.hrEmployees.addendum).sort(),
    );

    expect(viMessages.commands.hr.contract.addendum_templates).toBeTruthy();
    expect(en.commands.hr.contract.addendum_templates).toBeTruthy();
    expect(viMessages.commands.hr.contract.lifecycle_queue).toBeTruthy();
    expect(en.commands.hr.contract.lifecycle_queue).toBeTruthy();
    expect(viMessages.commands.hr.contract.reminders.send).toBeTruthy();
    expect(en.commands.hr.contract.reminders.send).toBeTruthy();

    for (const code of ['HR_LEGAL_ENTITY_NOT_FOUND', 'HR_CHAT_DEEP_LINK_INVALID'] as const) {
      const err = { code, status: 422, message: viMessages.kernelErrors.codes[code] };
      expect(describeError(err, translatorFor('vi'), 'vi')).toBe(viMessages.kernelErrors.codes[code]);
      expect(describeError(err, translatorFor('en'), 'en')).toBe(en.kernelErrors.codes[code]);
    }

    const stage23Combined = [
      JSON.stringify(viMessages.hrEmployees.contractLifecycle),
      JSON.stringify(en.hrEmployees.contractLifecycle),
      JSON.stringify([
        viMessages.hrEmployees.addendum.templateLabel,
        viMessages.hrEmployees.addendum.templatePlaceholder,
        viMessages.hrEmployees.addendum.templateAffectsPay,
        viMessages.hrEmployees.addendum.templateAffectsTitle,
        en.hrEmployees.addendum.templateLabel,
        en.hrEmployees.addendum.templatePlaceholder,
        en.hrEmployees.addendum.templateAffectsPay,
        en.hrEmployees.addendum.templateAffectsTitle,
      ]),
      JSON.stringify(viMessages.commands.hr.contract),
      JSON.stringify(en.commands.hr.contract),
      JSON.stringify(HR_SME_ADDENDUM_TEMPLATES),
    ].join(' ');
    expect(stage23Combined).not.toMatch(/[\u2013\u2014<>]/);

    expect(JSON.stringify(viMessages.hrEmployees.addendum)).not.toMatch(/[\u2013\u2014]/);
    expect(JSON.stringify(en.hrEmployees.addendum)).not.toMatch(/[\u2013\u2014]/);

    const msgVi = formatHrChatNotificationText({
      lang: 'vi',
      kind: 'contract_lifecycle_reminder',
      summaryMeta: { date: '2026-10-12' },
      deepLinkUrl: `https://app.ludy.test/o/acme/hr/employees?employeeId=${EMP_EXPIRED}&tab=contracts`,
    });
    const msgEn = formatHrChatNotificationText({
      lang: 'en',
      kind: 'contract_lifecycle_reminder',
      summaryMeta: { date: '2026-10-12' },
      deepLinkUrl: `https://app.ludy.test/o/acme/hr/employees?employeeId=${EMP_EXPIRED}&tab=contracts`,
    });
    expect(msgVi).not.toMatch(/[\u2013\u2014<>]/);
    expect(msgEn).not.toMatch(/[\u2013\u2014<>]/);
    expect(msgVi).toContain('hop dong');
    expect(msgVi).toContain(`employeeId=${EMP_EXPIRED}&tab=contracts`);
    expect(msgEn).toContain('Contract expiry and addendum reminder');
    expect(msgEn).toContain(`employeeId=${EMP_EXPIRED}&tab=contracts`);
  });

  it('renders lifecycle badges, Art. 20 warning, channel status, and 44px touch targets in VI/EN plus empty and 403 hide states', () => {
    setActiveLocale('vi');
    const htmlVi = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrContractLifecyclePanel queueOverride={sampleQueue()} />
        </I18nProvider>
      </QueryClientProvider>,
    ).replaceAll('&amp;', '&');
    expect(htmlVi).toContain('data-testid="hr-contract-lifecycle-panel"');
    expect(htmlVi).toContain('data-testid="hr-contract-lifecycle-send-btn"');
    expect(htmlVi).toContain('min-h-11');
    expect(htmlVi).toContain(viMessages.hrEmployees.contractLifecycle.title);
    expect(htmlVi).toContain('Nguyễn Quá Hạn HĐ');
    expect(htmlVi).toContain('data-testid="hr-contract-lifecycle-badge-fixed_term_expired"');
    expect(htmlVi).toContain('data-testid="hr-contract-lifecycle-badge-fixed_term_expiring"');
    expect(htmlVi).toContain('data-testid="hr-contract-lifecycle-badge-addendum_pending"');
    expect(htmlVi).toContain('data-testid="hr-contract-lifecycle-art20-badge"');
    expect(htmlVi).toContain(viMessages.hrEmployees.contractLifecycle.art20ConvertBadge);
    expect(htmlVi).toContain('Quản lý đã bật nhận tin');
    expect(htmlVi).toContain('Kênh quản trị chung');
    expect(htmlVi).toContain(viMessages.hrEmployees.contractLifecycle.handleBtn);

    setActiveLocale('en');
    const htmlEn = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrContractLifecyclePanel queueOverride={sampleQueue({ adminChannelReady: false })} />
        </I18nProvider>
      </QueryClientProvider>,
    ).replaceAll('&amp;', '&');
    expect(htmlEn).toContain(en.hrEmployees.contractLifecycle.title);
    expect(htmlEn).toContain(en.hrEmployees.contractLifecycle.sendBtn);
    expect(htmlEn).toContain(en.hrEmployees.contractLifecycle.art20ConvertBadge);
    expect(htmlEn).toContain(en.hrEmployees.contractLifecycle.chatOptInManager);
    expect(htmlEn).toContain(en.hrEmployees.contractLifecycle.chatNoChannel);
    expect(htmlEn).toContain(en.hrEmployees.contractLifecycle.handleBtn);

    const emptyHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrContractLifecyclePanel
            queueOverride={sampleQueue({
              totalPending: 0,
              fixedTermExpiredCount: 0,
              fixedTermExpiringCount: 0,
              addendumPendingCount: 0,
              mustConvertCount: 0,
              items: [],
            })}
          />
        </I18nProvider>
      </QueryClientProvider>,
    ).replaceAll('&amp;', '&');
    expect(emptyHtml).toContain(en.hrEmployees.contractLifecycle.emptyTitle);

    const hiddenHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrContractLifecyclePanel
            entities={[]}
            errorOverride={{ status: 403, code: 'FORBIDDEN', message: 'FORBIDDEN' }}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(hiddenHtml).toBe('');
  });

  it('dispatches reminders on 1-click send, renders Notice (including deferredCount when > 100), filters milestones, and triggers onHandleEmployee', async () => {
    sendRemindersMock.mockResolvedValueOnce({
      dryRun: false,
      dateVn: '2026-10-12',
      employeesCount: 3,
      queuedCount: 2,
      deduplicatedCount: 1,
      skippedNoChannelCount: 0,
      deferredCount: 5,
      items: [],
    });

    const onHandleEmployee = vi.fn();
    let capturedTree: ReactNode = null;
    function Probe() {
      hookDriver.inTargetComponent = true;
      hookDriver.stateCursor = 0;
      hookDriver.mutationCursor = 0;
      try {
        capturedTree = HrContractLifecyclePanel({
          queueOverride: sampleQueue(),
          entities: [],
          onHandleEmployee,
        });
        return capturedTree;
      } finally {
        hookDriver.inTargetComponent = false;
      }
    }

    setActiveLocale('vi');
    renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <Probe />
        </I18nProvider>
      </QueryClientProvider>,
    );

    const handleBtn = findByTestId(capturedTree, 'hr-contract-lifecycle-handle-btn')!;
    (handleBtn.props.onClick as () => void)();
    expect(onHandleEmployee).toHaveBeenCalledWith(EMP_EXPIRED, expect.objectContaining({ employeeId: EMP_EXPIRED }));

    const sendBtn = findByTestId(capturedTree, 'hr-contract-lifecycle-send-btn')!;
    (sendBtn.props.onClick as () => void)();
    await hookDriver.mutations[0]?.inFlight;

    expect(sendRemindersMock).toHaveBeenCalledWith({
      horizonDays: 30,
      dryRun: false,
    });

    const afterHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <Probe />
        </I18nProvider>
      </QueryClientProvider>,
    ).replaceAll('&amp;', '&');
    expect(afterHtml).toContain('data-testid="hr-contract-lifecycle-dispatch-notice"');
    expect(afterHtml).toContain('Đã xếp hàng 2 nhắc nhở, trùng lặp bỏ qua 1, thiếu kênh 0.');
    expect(afterHtml).toContain('Còn 5 mục quá giới hạn 100/lượt, nhấn gửi tiếp để xử lý.');

    const filterBtn = findByTestId(capturedTree, 'hr-contract-lifecycle-filter-addendum_pending')!;
    (filterBtn.props.onClick as () => void)();
    const filteredHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <Probe />
        </I18nProvider>
      </QueryClientProvider>,
    ).replaceAll('&amp;', '&');
    expect(filteredHtml).toContain('Lê Phụ Lục Nháp');
    expect(filteredHtml).not.toContain('Nguyễn Quá Hạn HĐ');
  });

  it('prefills HrAddendumPanel addendumNumber prefix and localized changeSummary when selecting an SME template', () => {
    const emp = sampleEmployee();
    cache.current.setQueryData(['hr', 'addendum', 'list', { employeeId: emp.id }], []);

    let capturedTree: ReactNode = null;
    function Probe() {
      hookDriver.inTargetComponent = true;
      hookDriver.stateCursor = 0;
      hookDriver.mutationCursor = 0;
      try {
        capturedTree = HrAddendumPanel({
          employee: emp,
          signEnabled: false,
          employer: null,
        });
        return capturedTree;
      } finally {
        hookDriver.inTargetComponent = false;
      }
    }

    setActiveLocale('vi');
    renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <Probe />
        </I18nProvider>
      </QueryClientProvider>,
    );

    const selectEl = findByTestId(capturedTree, 'hr-addendum-template-select')!;
    (selectEl.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'salary_raise' },
    });

    const afterViHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <Probe />
        </I18nProvider>
      </QueryClientProvider>,
    ).replaceAll('&amp;', '&');
    const salaryTpl = HR_SME_ADDENDUM_TEMPLATES.find((tpl) => tpl.templateKey === 'salary_raise')!;
    expect(afterViHtml).toContain(`${salaryTpl.vi.defaultAddendumPrefix}-01`);
    expect(afterViHtml).toContain(salaryTpl.vi.changeSummary);
    expect(afterViHtml).toContain('data-testid="hr-addendum-template-hints"');
    expect(afterViHtml).toContain(viMessages.hrEmployees.addendum.templateAffectsPay);

    setActiveLocale('en');
    renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <Probe />
        </I18nProvider>
      </QueryClientProvider>,
    );
    const selectElEn = findByTestId(capturedTree, 'hr-addendum-template-select')!;
    (selectElEn.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'title_promotion' },
    });
    const afterEnHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <Probe />
        </I18nProvider>
      </QueryClientProvider>,
    ).replaceAll('&amp;', '&');
    const titleTpl = HR_SME_ADDENDUM_TEMPLATES.find((tpl) => tpl.templateKey === 'title_promotion')!;
    expect(afterEnHtml).toContain(`${titleTpl.en.defaultAddendumPrefix}-01`);
    expect(afterEnHtml).toContain(titleTpl.en.changeSummary);
    expect(afterEnHtml).toContain(en.hrEmployees.addendum.templateAffectsTitle);
  });

  it('auto-opens Detail and HrAddendumPanel when ?employeeId=<uuid>&tab=contracts is in window.location.search', () => {
    vi.stubGlobal('window', { location: { search: `?employeeId=${EMP_EXPIRED}&tab=contracts` } });
    const emp = sampleEmployee(EMP_EXPIRED);
    cache.current.setQueryData(['org', 'get'], { role: 'owner', name: 'Cty Ánh Dương', members: [] });
    cache.current.setQueryData(['org', 'apps'], { apps: [] });
    cache.current.setQueryData(['hr', 'departments', 'list', { includeArchived: false }], []);
    cache.current.setQueryData(['legalEntities', 'list'], []);
    cache.current.setQueryData(['hr', 'payroll', 'employees', 'list', { status: 'active', limit: 200 }], []);
    cache.current.setQueryData(['hr', 'payroll', 'employees', 'get', { employeeId: EMP_EXPIRED }], emp);
    cache.current.setQueryData(['hr', 'addendum', 'list', { employeeId: EMP_EXPIRED }], []);

    setActiveLocale('vi');
    const html = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrEmployeesPage />
        </I18nProvider>
      </QueryClientProvider>,
    ).replaceAll('&amp;', '&');
    expect(html).toContain('data-testid="hr-contract-lifecycle-panel"');
    expect(html).toContain('data-testid="hr-employee-detail"');
    expect(html).toContain('data-testid="hr-addendum-panel"');
    expect(html).toContain('data-testid="hr-addendum-template-select"');
    expect(html).toContain('data-testid="hr-detail-renew-contract"');
  });
});
