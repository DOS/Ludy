// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for Issue #13042 Wave 54D:
// Confidential-safe hr_contract post-seal probation & expiry date sync card (zero AI).
import { readFileSync } from 'node:fs';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HrEmployeeSummary, SignEnvelopeObligationRecordContract } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { activeLocale, setActiveLocale } from '../src/i18n/runtime.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  modules: ['sign', 'hr'] as string[],
  throwOnModules: false,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: testState.modules }),
}));

vi.mock('../src/lib/org-modules.ts', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/org-modules.ts')>('../src/lib/org-modules.ts');
  return {
    ...actual,
    installedModules: () => {
      if (testState.throwOnModules) {
        throw new Error('config not loaded');
      }
      return testState.modules;
    },
  };
});

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'acme' }),
  useNavigate: () => vi.fn(),
  Link: ({
    children,
    to,
    params,
    search,
    ...rest
  }: {
    children?: unknown;
    to?: string;
    params?: Record<string, string>;
    search?: Record<string, string>;
    [k: string]: unknown;
  }) => {
    const resolvedPath =
      typeof to === 'string' && params?.slug ? to.replace('$slug', params.slug) : (to ?? '#');
    const qs = search ? new URLSearchParams(search).toString() : '';
    const href = qs ? `${resolvedPath}?${qs}` : resolvedPath;
    return (
      <a href={href} {...rest}>
        {children as never}
      </a>
    );
  },
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: testState.qc,
    client: {},
    clientForOrg: () => ({}),
    orglessClient: {},
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

const {
  HrContractPostSealCard,
  buildHrContractObligationUpsertInput,
  buildHrContractReminderTitle,
  canShowHrContractPostSealCard,
  hasHrContractReminder,
  isHrPrivilegedRole,
  resolveHrContractDateSummary,
  resolveHrContractEmployeeMatch,
} = await import('../src/components/sign/hr-contract-post-seal-card.tsx');
const { canShowPostSealBridge } = await import('../src/components/sign/post-seal-bridge-card.tsx');

function renderWithIntl(node: React.ReactElement, locale: 'vi' | 'en' = 'vi') {
  const prev = activeLocale();
  setActiveLocale(locale);
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={testState.qc}>
        <I18nProvider>{node}</I18nProvider>
      </QueryClientProvider>,
    );
  } finally {
    setActiveLocale(prev);
  }
}

function makeEmployee(overrides: Partial<HrEmployeeSummary> = {}): HrEmployeeSummary {
  return {
    id: '01900000-0000-7000-8000-000000000101',
    legalEntityId: '01900000-0000-7000-8000-000000000001',
    displayName: 'Nguyễn Minh Anh',
    departmentId: '01900000-0000-7000-8000-000000000050',
    departmentName: 'Vận hành',
    jobTitle: 'Chuyên viên nhân sự',
    linkedUserId: null,
    linkedMemberName: null,
    status: 'active',
    endedOn: null,
    isForeign: false,
    workPermitExempt: false,
    workPermitExpiresOn: null,
    hasWorkPermitNumber: false,
    current: {
      id: '01900000-0000-7000-8000-000000000201',
      effectiveFrom: '2026-01-15',
      contractType: 'fixed_term',
      region: 'I',
      baseWage: '18500000',
      payFunction: 'admin',
      payBasis: 'monthly',
      hourlyRate: null,
      pieceRate: null,
      scheduledHoursPerDay: '8',
      taxResident: true,
      contractForm: 'electronic',
      termMonths: 12,
      contractEndOn: '2027-01-14',
      fixedTermSequence: 1,
      probationRoleTier: 'college_or_above',
      probationEndOn: '2026-03-15',
      probationWage: '15725000',
    },
    hasIdentityNumber: true,
    hasAccountNumber: true,
    contractAlerts: [],
    ...overrides,
  };
}

function makeObligation(
  overrides: Partial<SignEnvelopeObligationRecordContract> = {},
): SignEnvelopeObligationRecordContract {
  return {
    id: '01900000-0000-7000-8000-000000000801',
    orgId: '01900000-0000-7000-8000-000000000001',
    envelopeId: '01900000-0000-7000-8000-000000000901',
    status: 'confirmed',
    counterpartyName: 'Nguyễn Minh Anh',
    counterpartyTaxCode: null,
    effectiveDate: '2026-01-15',
    expiryDate: '2027-01-14',
    renewalNoticeDays: null,
    autoRenew: false,
    contractValue: null,
    currency: 'VND',
    proposal: null,
    promptVersion: null,
    confirmedAt: '2026-01-16T00:00:00.000Z',
    confirmedBy: '01900000-0000-7000-8000-000000000099',
    createdBy: '01900000-0000-7000-8000-000000000099',
    createdAt: '2026-01-16T00:00:00.000Z',
    updatedAt: '2026-01-16T00:00:00.000Z',
    obligations: [],
    ...overrides,
  };
}

const SEALED_HR_ENVELOPE = {
  id: '01900000-0000-7000-8000-000000000901',
  title: 'Hợp đồng lao động - Nguyễn Minh Anh',
  status: 'completed',
  sealStatus: 'sealed',
  sourceKind: 'hr_contract',
  sourceId: '01900000-0000-7000-8000-000000000201',
  completedAt: '2026-01-15T08:00:00.000Z',
};

beforeEach(() => {
  testState.modules = ['sign', 'hr'];
  testState.throwOnModules = false;
  testState.qc.clear();
});

afterEach(() => {
  testState.qc.clear();
  vi.restoreAllMocks();
});

describe('HrContractPostSealCard visibility and confidentiality gates (#13042)', () => {
  it('restricts isHrPrivilegedRole strictly to owner and admin', () => {
    expect(isHrPrivilegedRole('owner')).toBe(true);
    expect(isHrPrivilegedRole('admin')).toBe(true);
    expect(isHrPrivilegedRole('member')).toBe(false);
    expect(isHrPrivilegedRole('viewer')).toBe(false);
    expect(isHrPrivilegedRole('')).toBe(false);
    expect(isHrPrivilegedRole(null)).toBe(false);
    expect(isHrPrivilegedRole(undefined)).toBe(false);
  });

  it('gates visibility on sealed hr_contract, privileged role, and hr module, separate from PostSealBridgeCard', () => {
    expect(
      canShowHrContractPostSealCard({
        status: 'completed',
        sealStatus: 'sealed',
        sourceKind: 'hr_contract',
        role: 'owner',
        modules: ['sign', 'hr'],
      }),
    ).toBe(true);
    expect(
      canShowHrContractPostSealCard({
        status: 'completed',
        sealStatus: 'sealed',
        sourceKind: 'hr_contract',
        role: 'admin',
        modules: ['sign', 'hr'],
      }),
    ).toBe(true);

    // Non-privileged roles are strictly blocked.
    expect(
      canShowHrContractPostSealCard({
        status: 'completed',
        sealStatus: 'sealed',
        sourceKind: 'hr_contract',
        role: 'member',
        modules: ['sign', 'hr'],
      }),
    ).toBe(false);
    expect(
      canShowHrContractPostSealCard({
        status: 'completed',
        sealStatus: 'sealed',
        sourceKind: 'hr_contract',
        role: 'viewer',
        modules: ['sign', 'hr'],
      }),
    ).toBe(false);

    // Disabled hr module hides the card.
    expect(
      canShowHrContractPostSealCard({
        status: 'completed',
        sealStatus: 'sealed',
        sourceKind: 'hr_contract',
        role: 'owner',
        modules: ['sign', 'finance', 'crm'],
      }),
    ).toBe(false);

    // Non-hr_contract and unsealed envelopes are hidden.
    expect(
      canShowHrContractPostSealCard({
        status: 'completed',
        sealStatus: 'sealed',
        sourceKind: 'crm_quote',
        role: 'owner',
        modules: ['sign', 'hr'],
      }),
    ).toBe(false);
    expect(
      canShowHrContractPostSealCard({
        status: 'sent',
        sealStatus: 'pending',
        sourceKind: 'hr_contract',
        role: 'owner',
        modules: ['sign', 'hr'],
      }),
    ).toBe(false);

    // Commercial PostSealBridgeCard must remain strictly closed for hr_contract.
    expect(canShowPostSealBridge(SEALED_HR_ENVELOPE)).toBe(false);
  });

  it('contains zero AI imports or AI endpoint references in hr-contract-post-seal-card.tsx', () => {
    const source = readFileSync(
      new URL('../src/components/sign/hr-contract-post-seal-card.tsx', import.meta.url),
      'utf8',
    );
    expect(source).not.toMatch(/AiActionButton|useAiAvailability|draftPostSealSummary|extractObligations|ai\./);
  });
});

describe('HrContractPostSealCard deterministic date resolution and reminder payloads (#13042)', () => {
  it('matches employee strictly by employment terms ID or employee ID without guessing by name', () => {
    const emp = makeEmployee();
    expect(resolveHrContractEmployeeMatch([emp], emp.current?.id)?.id).toBe(emp.id);
    expect(resolveHrContractEmployeeMatch([emp], emp.id)?.id).toBe(emp.id);
    expect(resolveHrContractEmployeeMatch([emp], '01900000-0000-7000-8000-000000009999')).toBeNull();
    expect(resolveHrContractEmployeeMatch([emp], null)).toBeNull();
  });

  it('resolves deterministic dates and indefinite-term fallback', () => {
    const emp = makeEmployee();
    const summary = resolveHrContractDateSummary({ employee: emp, obligation: null });
    expect(summary).toEqual({
      effectiveDate: '2026-01-15',
      probationEndDate: '2026-03-15',
      expiryDate: '2027-01-14',
      isIndefiniteTerm: false,
      datesConfirmed: false,
    });

    const confirmedSummary = resolveHrContractDateSummary({
      employee: emp,
      obligation: makeObligation(),
    });
    expect(confirmedSummary.datesConfirmed).toBe(true);

    const indefiniteEmp = makeEmployee({
      current: {
        ...emp.current!,
        contractType: 'indefinite',
        contractEndOn: null,
        probationEndOn: null,
      },
    });
    // Indefinite HR contract overrides any stale expiryDate stored on the envelope obligation.
    const indefiniteSummary = resolveHrContractDateSummary({
      employee: indefiniteEmp,
      obligation: makeObligation({ expiryDate: '2027-01-14' }),
    });
    expect(indefiniteSummary.isIndefiniteTerm).toBe(true);
    expect(indefiniteSummary.expiryDate).toBeNull();
    expect(indefiniteSummary.datesConfirmed).toBe(false);
  });

  it('builds deterministic zero-AI obligation payloads without leaking salary or overwriting dates on reminders', () => {
    const emp = makeEmployee();
    const title = buildHrContractReminderTitle('probation', emp.displayName, {
      probationPrefix: 'Đánh giá hết thử việc',
      expiryPrefix: 'Rà soát hết hạn HĐLĐ',
      fallbackEmployee: 'Nhân sự',
    });
    expect(title).toBe('Đánh giá hết thử việc: Nguyễn Minh Anh');

    const confirmPayload = buildHrContractObligationUpsertInput({
      envelopeId: SEALED_HR_ENVELOPE.id,
      existingObligation: null,
      employee: emp,
      dates: { effectiveDate: '2026-01-15', expiryDate: '2027-01-14', isIndefiniteTerm: false },
      applyDates: true,
    });
    expect(confirmPayload.contractValue).toBeNull();
    expect(confirmPayload.effectiveDate).toBe('2026-01-15');
    expect(confirmPayload.expiryDate).toBe('2027-01-14');

    // Adding a reminder preserves existing custom dates on the envelope instead of overwriting them with HR values.
    const customExisting = makeObligation({
      effectiveDate: '2026-02-01',
      expiryDate: '2028-02-01',
    });
    const reminderPayload = buildHrContractObligationUpsertInput({
      envelopeId: SEALED_HR_ENVELOPE.id,
      existingObligation: customExisting,
      employee: emp,
      dates: { effectiveDate: '2026-01-15', expiryDate: '2027-01-14', isIndefiniteTerm: false },
      applyDates: false,
      reminder: { kind: 'probation', title, dueDate: '2026-03-15' },
    });
    expect(reminderPayload.effectiveDate).toBe('2026-02-01');
    expect(reminderPayload.expiryDate).toBe('2028-02-01');
    expect(reminderPayload.obligations).toEqual([
      {
        title: 'Đánh giá hết thử việc: Nguyễn Minh Anh',
        dueDate: '2026-03-15',
        status: 'pending',
        pageNumber: null,
        quoteExcerpt: null,
        proposedByAi: false,
      },
    ]);

    const existingWithReminder = makeObligation({
      obligations: [
        {
          id: '01900000-0000-7000-8000-000000000777',
          title,
          dueDate: '2026-03-15',
          status: 'pending',
          pageNumber: null,
          quoteExcerpt: null,
          proposedByAi: false,
          completedAt: null,
        },
      ],
    });
    // Cross-locale and rename-safe deduplication: VI reminder prevents EN duplicate on same dueDate.
    expect(hasHrContractReminder(existingWithReminder, 'probation', '2026-03-15')).toBe(true);
    const dedupedPayload = buildHrContractObligationUpsertInput({
      envelopeId: SEALED_HR_ENVELOPE.id,
      existingObligation: existingWithReminder,
      employee: emp,
      dates: { effectiveDate: '2026-01-15', expiryDate: '2027-01-14', isIndefiniteTerm: false },
      applyDates: false,
      reminder: { kind: 'probation', title: 'Probation review: Renamed Person', dueDate: '2026-03-15' },
    });
    expect(dedupedPayload.obligations).toHaveLength(1);
  });
});

describe('HrContractPostSealCard SSR rendering (#13042)', () => {
  it('renders deterministic dates, Ludy HR deep-link, reminders, and Decree 337 notice for owner/admin', () => {
    const emp = makeEmployee();
    testState.qc.setQueryData(['hr', 'payroll', 'employees', 'list', { status: 'all', limit: 500 }], [emp]);
    testState.qc.setQueryData(['sign', 'obligation', SEALED_HR_ENVELOPE.id], { obligation: null });

    const htmlVi = renderWithIntl(
      <HrContractPostSealCard slug="acme" envelope={SEALED_HR_ENVELOPE} role="owner" />,
      'vi',
    );
    expect(htmlVi).toContain('data-testid="hr-contract-post-seal-card"');
    expect(htmlVi).toContain('0 AI · Xác định');
    expect(htmlVi).toContain('Nguyễn Minh Anh');
    expect(htmlVi).toContain('Ngày hiệu lực');
    expect(htmlVi).toContain('Hết thử việc');
    expect(htmlVi).toContain('Ngày hết hạn');
    expect(htmlVi).toContain('/acme/hr/employees?employeeId=01900000-0000-7000-8000-000000000101&amp;tab=contracts');
    expect(htmlVi).toContain('data-testid="hr-contract-confirm-dates-btn"');
    expect(htmlVi).toContain('data-testid="hr-contract-probation-reminder-btn"');
    expect(htmlVi).toContain('data-testid="hr-contract-expiry-reminder-btn"');
    expect(htmlVi).toContain('Nghị định 337/2025/NĐ-CP');
    expect(htmlVi).toContain('min-h-11');
    expect(htmlVi).toContain('[overflow-wrap:anywhere]');
    expect(htmlVi).not.toContain('18500000');

    const htmlEn = renderWithIntl(
      <HrContractPostSealCard slug="acme" envelope={SEALED_HR_ENVELOPE} role="admin" />,
      'en',
    );
    expect(htmlEn).toContain('0 AI · Deterministic');
    expect(htmlEn).toContain('Effective date');
    expect(htmlEn).toContain('Probation end');
    expect(htmlEn).toContain('Expiry date');
    expect(htmlEn).toContain('Decree 337/2025/ND-CP');
  });

  it('renders nothing for non-privileged members or when hr module is disabled', () => {
    const memberHtml = renderWithIntl(
      <HrContractPostSealCard slug="acme" envelope={SEALED_HR_ENVELOPE} role="member" />,
      'vi',
    );
    expect(memberHtml).toBe('');

    testState.modules = ['sign', 'finance'];
    const hrOffHtml = renderWithIntl(
      <HrContractPostSealCard slug="acme" envelope={SEALED_HR_ENVELOPE} role="owner" />,
      'vi',
    );
    expect(hrOffHtml).toBe('');
  });

  it('disables write buttons while employeesQuery is pending or errored, and shows error separately from unlinked state', () => {
    // 1. Pending employeesQuery with a saved expiry date in obligation must keep write buttons disabled.
    testState.qc.setQueryData(['sign', 'obligation', SEALED_HR_ENVELOPE.id], {
      obligation: makeObligation({ status: 'proposed' }),
    });
    const pendingHtml = renderWithIntl(
      <HrContractPostSealCard slug="acme" envelope={SEALED_HR_ENVELOPE} role="owner" />,
      'vi',
    );
    expect(pendingHtml).toContain('data-testid="hr-contract-expiry-reminder-btn"');
    expect(pendingHtml).toMatch(/disabled=""[^>]*data-testid="hr-contract-expiry-reminder-btn"/);
    expect(pendingHtml).toMatch(/disabled=""[^>]*data-testid="hr-contract-confirm-dates-btn"/);

    // 2. Errored employeesQuery renders the error state instead of the unlinked note and keeps writes disabled.
    testState.qc
      .getQueryCache()
      .build(testState.qc, {
        queryKey: ['hr', 'payroll', 'employees', 'list', { status: 'all', limit: 500 }],
      })
      .setState({
        status: 'error',
        error: new Error('HR read unavailable'),
        fetchStatus: 'idle',
        data: undefined,
      });
    const errorHtml = renderWithIntl(
      <HrContractPostSealCard slug="acme" envelope={SEALED_HR_ENVELOPE} role="owner" />,
      'vi',
    );
    expect(errorHtml).toContain('data-testid="hr-contract-post-seal-employee-error"');
    expect(errorHtml).toContain('HR read unavailable');
    expect(errorHtml).not.toContain('data-testid="hr-contract-post-seal-unlinked-note"');
    expect(errorHtml).toMatch(/disabled=""[^>]*data-testid="hr-contract-expiry-reminder-btn"/);
    expect(errorHtml).toMatch(/disabled=""[^>]*data-testid="hr-contract-confirm-dates-btn"/);
  });

  it('blocks writes and shows pending proposal hint when obligation.proposal is present', () => {
    const emp = makeEmployee();
    testState.qc.setQueryData(['hr', 'payroll', 'employees', 'list', { status: 'all', limit: 500 }], [emp]);
    testState.qc.setQueryData(['sign', 'obligation', SEALED_HR_ENVELOPE.id], {
      obligation: makeObligation({
        status: 'proposed',
        proposal: {
          counterpartyName: 'Nguyễn Minh Anh',
          counterpartyTaxCode: null,
          effectiveDate: '2026-01-15',
          expiryDate: '2027-01-14',
          renewalNoticeDays: null,
          autoRenew: false,
          contractValue: null,
          currency: 'VND',
          obligations: [],
          citations: [],
          proposedByAi: true,
        },
      }),
    });
    const html = renderWithIntl(
      <HrContractPostSealCard slug="acme" envelope={SEALED_HR_ENVELOPE} role="owner" />,
      'vi',
    );
    expect(html).toContain('data-testid="hr-contract-pending-proposal-hint"');
    expect(html).toMatch(/disabled=""[^>]*data-testid="hr-contract-confirm-dates-btn"/);
    expect(html).toMatch(/disabled=""[^>]*data-testid="hr-contract-probation-reminder-btn"/);
    expect(html).toMatch(/disabled=""[^>]*data-testid="hr-contract-expiry-reminder-btn"/);
  });
});
