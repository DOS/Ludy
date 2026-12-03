// SPDX-License-Identifier: AGPL-3.0-only
// UI SSR, Art. 20 guard, accessibility, i18n parity, and eSign handoff tests for Stage 9C (S9-3, #6011).
import { QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrContractRenewalPreviewResult,
  HrEmployee,
  HrEmployeeSummary,
  HrEmploymentView,
  HrProbationPreviewResult,
  HrProbationReviewView,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  modules: ['hr', 'projects', 'sign'] as string[],
  calls: [] as Array<{ step: string; args: unknown }>,
  currentOrg: 'acme' as string | null,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: state.modules }),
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

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
            queryFn: () => Promise.reject(new Error(`not fetched: ${path.join('.')}`)),
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  const makeRpcClient = (pinnedOrg: string | null) => ({
    sign: {
      envelope: {
        create: async (input: unknown) => {
          state.calls.push({ step: 'sign.envelope.create', args: { input, pinnedOrg } });
          return { envelopeId: '01900000-0000-7000-8000-000000000801', status: 'draft', inspectStatus: 'pending', version: 1 };
        },
      },
      signer: {
        add: async (input: unknown) => {
          state.calls.push({ step: 'sign.signer.add', args: { input, pinnedOrg } });
          return { envelopeId: '01900000-0000-7000-8000-000000000801', signerId: '01900000-0000-7000-8000-000000000802', routingOrder: 1, status: 'waiting', version: 2 };
        },
      },
    },
    hr: {
      employee: {
        contractPdf: async (input: unknown) => {
          state.calls.push({ step: 'hr.employee.contractPdf', args: { input, pinnedOrg } });
          return {
            filename: 'hop-dong-lao-dong.pdf',
            contentType: 'application/pdf',
            pdfBase64: btoa('%PDF-1.4 tagged'),
            title: 'Hợp đồng lao động - Nguyễn Thị Thu Hương (2026-01-26)',
            contractNumber: 'HDLD-20260126-000001',
            employeeName: 'Nguyễn Thị Thu Hương',
            employeeEmail: 'huong@company.test',
          };
        },
      },
      contract: {
        renewalCheck: vi.fn(),
        renew: vi.fn(),
      },
      recruiting: {
        candidates: { list: async () => [] },
      },
    },
  });
  return {
    orpc: node([]),
    client: makeRpcClient(null),
    clientForOrg: (slug: string) => makeRpcClient(slug),
    getCurrentOrg: () => state.currentOrg,
    queryClient: state.client,
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    resetStepUp: vi.fn(),
    STEP_UP_REQUIRED_EVENT: 'ludy:stepup',
    uploadFiles: async () => {
      state.calls.push({ step: 'uploadFiles', args: {} });
      return { files: [{ fileId: '01900000-0000-7000-8000-000000000800' }] };
    },
  };
});

const {
  HrContractRenewalDrawer,
  buildRenewCommandInput,
  buildRenewalFormState,
  evaluateLocalRenewalState,
} = await import('../src/components/hr-contract-renewal-drawer.tsx');
const { performHrContractSignHandoff } = await import('../src/components/hr-contract-sign-handoff.tsx');
const { HrProbationPanel } = await import('../src/components/hr-probation-panel.tsx');
const { todayItemPath } = await import('../src/components/today-list.tsx');
const { Detail, HrEmployeesPage } = await import('../src/routes/hr-employees.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const EMP_ID = '00000000-0000-7000-8000-000000000951';
const TERM_ID = '00000000-0000-7000-8000-000000000952';
const LE_ID = '00000000-0000-7000-8000-000000000953';

const CURRENT_TERM: HrEmploymentView = {
  id: TERM_ID,
  effectiveFrom: '2026-01-01',
  contractType: 'fixed_term',
  region: 'I',
  baseWage: '18000000',
  payFunction: 'admin',
  payBasis: 'monthly',
  hourlyRate: null,
  pieceRate: null,
  scheduledHoursPerDay: null,
  taxResident: true,
  contractForm: 'electronic',
  termMonths: 12,
  contractEndOn: '2026-12-31',
  fixedTermSequence: 1,
  probationRoleTier: 'college_or_above',
  probationEndOn: '2026-03-01',
  probationWage: '15300000',
};

const SAMPLE_PREVIEW: HrContractRenewalPreviewResult = {
  employeeId: EMP_ID,
  displayName: 'Nguyễn Thị Thu Hương',
  legalEntityId: LE_ID,
  departmentName: 'Kế toán',
  jobTitle: 'Kế toán viên',
  isForeign: false,
  employeeEmail: 'huong@company.test',
  current: CURRENT_TERM,
  latestProbationReview: {
    id: '00000000-0000-7000-8000-000000000954',
    decision: 'pass',
    decidedAt: '2026-02-28T09:00:00Z',
    periodStart: '2026-01-01',
    periodEnd: '2026-03-01',
    probationEndOn: '2026-03-01',
    extendedUntil: null,
    reviewNote: 'Hoàn thành tốt công việc thử việc.',
  },
  art20: {
    consecutiveFixedTermCount: 1,
    activeContractStartDate: '2026-01-01',
    activeFixedTermEndOn: '2026-12-31',
    activeFixedTermSequence: 1,
    mustConvertToIndefinite: false,
    nextFixedTermSequence: 2,
    recommendedContractType: 'fixed_term',
  },
  suggested: {
    mode: 'probation_conversion',
    effectiveFrom: '2026-03-02',
    contractType: 'fixed_term',
    contractForm: 'electronic',
    termMonths: 12,
    contractEndOn: '2027-03-01',
    fixedTermSequence: 2,
    region: 'I',
    baseWage: '18000000',
    payFunction: 'admin',
    payBasis: 'monthly',
    hourlyRate: null,
    pieceRate: null,
    scheduledHoursPerDay: null,
    taxResident: true,
  },
  contractAlerts: [],
};

function renderWithProviders(ui: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={state.client}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );
}

describe('Stage 9C probation conversion & Art. 20 contract renewal UI (#6011)', () => {
  beforeEach(() => {
    state.client.clear();
    state.modules = ['hr', 'projects', 'sign'];
    state.calls = [];
    state.currentOrg = 'acme';
  });

  it('routes hr.today expiry and probation alerts to focused /hr/employees views', () => {
    expect(
      todayItemPath('acme', { app: 'hr', id: 'probation-ending', href: '/hr/employees' }),
    ).toBe('/o/acme/hr/employees?focus=probation');
    expect(
      todayItemPath('acme', { app: 'hr', id: 'contracts-expiring', href: '/hr/employees' }),
    ).toBe('/o/acme/hr/employees?focus=expiring');
    expect(
      todayItemPath('acme', { app: 'hr', id: 'contracts-expired', href: '/hr/employees' }),
    ).toBe('/o/acme/hr/employees?focus=expiring');
    expect(
      todayItemPath('acme', { app: 'hr', id: 'leave-approvals', href: '/hr/employees' }),
    ).toBe('/o/acme/hr/employees');
  });

  it('enforces Art. 20 block on 3rd consecutive fixed-term contract unless statutory exception override is provided', () => {
    const blockedPreview: HrContractRenewalPreviewResult = {
      ...SAMPLE_PREVIEW,
      art20: {
        consecutiveFixedTermCount: 2,
        activeContractStartDate: '2026-01-01',
        activeFixedTermEndOn: '2026-12-31',
        activeFixedTermSequence: 2,
        mustConvertToIndefinite: true,
        nextFixedTermSequence: null,
        recommendedContractType: 'indefinite',
      },
      suggested: {
        ...SAMPLE_PREVIEW.suggested,
        mode: 'contract_renewal',
        effectiveFrom: '2027-01-01',
        contractType: 'indefinite',
        termMonths: null,
        contractEndOn: null,
        fixedTermSequence: null,
      },
    };

    const form = buildRenewalFormState(blockedPreview);
    expect(evaluateLocalRenewalState(form, blockedPreview).valid).toBe(true);

    // Switching back to fixed_term triggers deterministic Art. 20 block.
    const forcedFixed = {
      ...form,
      contractType: 'fixed_term' as const,
      termMonths: '12',
      contractEndOn: '2027-12-31',
    };
    const blockedEval = evaluateLocalRenewalState(forcedFixed, blockedPreview);
    expect(blockedEval.art20Blocked).toBe(true);
    expect(blockedEval.valid).toBe(false);

    // Providing explicit statutory exception + audit note >= 5 chars unblocks cleanly.
    const withException = {
      ...forcedFixed,
      useArt20Exception: true,
      art20ExceptionCode: 'elderly_employee' as const,
      art20ExceptionNote: 'NLĐ cao tuổi tiếp tục thỏa thuận HĐLĐ có thời hạn.',
    };
    const overrideEval = evaluateLocalRenewalState(withException, blockedPreview);
    expect(overrideEval.art20Blocked).toBe(false);
    expect(overrideEval.valid).toBe(true);

    const foreignMismatchEval = evaluateLocalRenewalState(
      {
        ...withException,
        art20ExceptionCode: 'foreign_employee' as const,
        art20ExceptionNote: 'Giấy phép lao động số 999.',
      },
      blockedPreview,
    );
    expect(foreignMismatchEval.foreignMismatch).toBe(true);
    expect(foreignMismatchEval.valid).toBe(false);

    const payload = buildRenewCommandInput(EMP_ID, withException);
    expect(payload).toMatchObject({
      employeeId: EMP_ID,
      mode: 'contract_renewal',
      contractType: 'fixed_term',
      art20ExceptionCode: 'elderly_employee',
      art20ExceptionNote: 'NLĐ cao tuổi tiếp tục thỏa thuận HĐLĐ có thời hạn.',
    });

    // Substantive under-one-month target ('none') after 2 consecutive contracts is also Art. 20 blocked.
    const forcedShort = {
      ...form,
      contractType: 'none' as const,
      termMonths: '',
      contractEndOn: '2027-01-20',
      fixedTermSequence: '' as const,
    };
    const shortBlocked = evaluateLocalRenewalState(forcedShort, blockedPreview);
    expect(shortBlocked.art20Blocked).toBe(true);
    expect(shortBlocked.valid).toBe(false);

    // Mid-term probation_conversion after 2 consecutive contracts MUST NOT bypass Art. 20(2).
    const probationBypassEval = evaluateLocalRenewalState(
      {
        ...form,
        mode: 'probation_conversion',
        effectiveFrom: '2026-06-01',
        contractType: 'fixed_term',
        termMonths: '12',
        contractEndOn: '2026-12-31',
        fixedTermSequence: '2',
      },
      blockedPreview,
    );
    expect(probationBypassEval.art20Blocked).toBe(true);
    expect(probationBypassEval.valid).toBe(false);

    // Preserves non-zero baseWage when renewing hourly or piece_rate contracts.
    const hourlyPayload = buildRenewCommandInput(EMP_ID, {
      ...form,
      payBasis: 'hourly',
      baseWage: '10000000',
      hourlyRate: '95000',
    });
    expect(hourlyPayload.baseWage).toBe('10000000');
    expect(hourlyPayload.hourlyRate).toBe('95000');
  });

  it('renders HrContractRenewalDrawer with eSign primary CTA when sign is on and PDF fallback when sign is off', () => {
    state.client.setQueryData(
      ['hr', 'contract', 'renewalPreview', { employeeId: EMP_ID, mode: 'probation_conversion' }],
      SAMPLE_PREVIEW,
    );

    const htmlWithSignVi = renderWithProviders(
      <HrContractRenewalDrawer
        open={true}
        employeeId={EMP_ID}
        initialMode="probation_conversion"
        signEnabled={true}
        onClose={() => {}}
      />,
      'vi',
    );
    expect(htmlWithSignVi).toContain('data-testid="hr-contract-renewal-drawer"');
    expect(htmlWithSignVi).toContain('data-testid="hr-renewal-probation-card"');
    expect(htmlWithSignVi).toContain('data-testid="hr-renewal-art20-banner"');
    expect(htmlWithSignVi).toContain('data-testid="hr-renewal-ly-check"');
    expect(htmlWithSignVi).toContain('data-testid="hr-renewal-submit-esign"');
    expect(htmlWithSignVi).toContain('data-testid="hr-renewal-submit-pdf"');
    expect(htmlWithSignVi).not.toContain('\u2014');
    expect(htmlWithSignVi).not.toContain('\u2013');

    const htmlNoSignEn = renderWithProviders(
      <HrContractRenewalDrawer
        open={true}
        employeeId={EMP_ID}
        initialMode="probation_conversion"
        signEnabled={false}
        onClose={() => {}}
      />,
      'en',
    );
    expect(htmlNoSignEn).toContain('data-testid="hr-renewal-submit-pdf"');
    expect(htmlNoSignEn).not.toContain('data-testid="hr-renewal-submit-esign"');
    expect(htmlNoSignEn).toContain('Confirm &amp; Download Contract PDF');
  });

  it('renders 1-click entrypoints on HrProbationPanel, HrEmployeesPage, and Detail', () => {
    const probPreview: HrProbationPreviewResult = {
      employeeId: EMP_ID,
      employeeName: 'Nguyễn Thị Thu Hương',
      linkedUserId: null,
      departmentName: 'Kế toán',
      jobTitle: 'Kế toán viên',
      probationEndOn: '2026-03-01',
      periodStart: '2026-01-01',
      periodEnd: '2026-03-01',
      projectsAvailable: false,
      completedTasksCount: 0,
      completedTasks: [],
      attendance: {
        monthCount: 2,
        annualLeaveDays: '0',
        personalPaidLeaveDays: '0',
        unpaidLeaveDays: '0',
        sicknessBhxhDays: '0',
        maternityBhxhDays: '0',
        overtimeHours: '0',
        overtimeRequestsCount: 0,
      },
    };
    const reviews: HrProbationReviewView[] = [
      {
        id: '00000000-0000-7000-8000-000000000955',
        employeeId: EMP_ID,
        employeeName: 'Nguyễn Thị Thu Hương',
        reviewerUserId: '00000000-0000-7000-8000-000000000956',
        probationEndOn: '2026-03-01',
        periodStart: '2026-01-01',
        periodEnd: '2026-03-01',
        completedTasksCount: 0,
        completedTasks: [],
        projectsAvailable: false,
        attendance: probPreview.attendance,
        decision: 'pass',
        extendedUntil: null,
        reviewNote: 'Đạt yêu cầu.',
        aiDraftNote: null,
        decidedAt: '2026-02-28T09:00:00Z',
        createdAt: '2026-02-28T09:00:00Z',
      },
    ];
    state.client.setQueryData(['hr', 'probation', 'preview', { employeeId: EMP_ID }], probPreview);
    state.client.setQueryData(['hr', 'probation', 'list', { employeeId: EMP_ID, limit: 20 }], reviews);

    const probHtml = renderWithProviders(
      <HrProbationPanel employeeId={EMP_ID} employments={[CURRENT_TERM]} onConvertToOfficial={() => {}} />,
      'vi',
    );
    expect(probHtml).toContain('data-testid="hr-probation-convert-official"');

    // Once converted (post-probation official employment row after 2026-03-01), button hides cleanly.
    const convertedHtml = renderWithProviders(
      <HrProbationPanel
        employeeId={EMP_ID}
        employments={[
          {
            ...CURRENT_TERM,
            effectiveFrom: '2026-03-02',
            probationEndOn: null,
            probationRoleTier: null,
            probationWage: null,
          },
          CURRENT_TERM,
        ]}
        onConvertToOfficial={() => {}}
      />,
      'vi',
    );
    expect(convertedHtml).not.toContain('data-testid="hr-probation-convert-official"');

    const empSummary: HrEmployeeSummary = {
      id: EMP_ID,
      legalEntityId: LE_ID,
      displayName: 'Nguyễn Thị Thu Hương',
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
      current: CURRENT_TERM,
      hasIdentityNumber: false,
      hasAccountNumber: false,
      contractAlerts: [
        {
          code: 'probation_ending_soon',
          severity: 'warning',
          targetDate: '2026-03-01',
          daysRemaining: 2,
          message: 'Probation ends in 2 days.',
          cite: 'Labor Code 2019 Art. 27',
        },
      ],
    };
    state.client.setQueryData(['org', 'get'], { role: 'owner', name: 'Cty Ánh Dương', members: [] });
    state.client.setQueryData(['org', 'apps'], { apps: [{ id: 'sign', effective: true }] });
    state.client.setQueryData(['hr', 'departments', 'list', { includeArchived: false }], []);
    state.client.setQueryData(['legalEntities', 'list'], []);
    state.client.setQueryData(['hr', 'payroll', 'employees', 'list', { status: 'active', limit: 200 }], [empSummary]);

    const pageHtml = renderWithProviders(<HrEmployeesPage />, 'vi');
    expect(pageHtml).toContain('data-testid="hr-employees-focus-banner"');
    expect(pageHtml).toContain('data-testid="hr-employee-quick-renew"');

    const empDetail: HrEmployee = {
      ...empSummary,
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
      employments: [CURRENT_TERM],
      dependents: [],
    };
    state.client.setQueryData(['hr', 'payroll', 'employees', 'get', { employeeId: EMP_ID }], empDetail);
    const detailHtml = renderWithProviders(
      <Detail employeeId={EMP_ID} owner={true} departments={[]} onClose={() => {}} />,
      'vi',
    );
    expect(detailHtml).toContain('data-testid="hr-detail-renew-contract"');
  });

  it('requests includeSignTags: true on server contractPdf during eSign handoff and preserves vi/en i18n parity', async () => {
    await performHrContractSignHandoff({
      source: {
        employment: CURRENT_TERM,
        employee: { id: EMP_ID, displayName: 'Nguyễn Thị Thu Hương' },
      },
      slug: 'acme',
      envelopeTitle: 'Hợp đồng lao động - Nguyễn Thị Thu Hương (2026-01-01)',
      signerRoleLabel: 'Người lao động',
      navigate: () => {},
    });

    const pdfCall = state.calls.find((c) => c.step === 'hr.employee.contractPdf');
    expect(pdfCall?.args).toMatchObject({
      input: { employeeId: EMP_ID, termsId: TERM_ID, includeSignTags: true },
    });

    expect(Object.keys(viMessages.hrEmployees.renewal).sort()).toEqual(
      Object.keys(en.hrEmployees.renewal).sort(),
    );
    expect(JSON.stringify(viMessages.hrEmployees.renewal)).not.toMatch(/[\u2013\u2014]/);
    expect(JSON.stringify(en.hrEmployees.renewal)).not.toMatch(/[\u2013\u2014]/);
  });
});
