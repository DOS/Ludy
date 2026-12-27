// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 23 (S23-2, #8479): UI SSR, accessibility, mobile >=44px target, and i18n parity tests
// for contract addendum eSign bridge & auto-sync into payroll employment.
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HrAddendumView, HrEmployee } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { KERNEL_ERROR_CODES } from '../src/lib/kernel-errors.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['hr', 'sign'] }),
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
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  },
  useNavigate: () => vi.fn(),
  useParams: () => ({ slug: 'acme' }),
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
        addendum: {
          create: vi.fn(),
          issue: vi.fn(),
          void: vi.fn(),
          pdf: vi.fn(),
          check: vi.fn(),
          esign: { link: vi.fn(), sync: vi.fn() },
        },
      },
    },
    queryClient: cache.current,
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    resetStepUp: vi.fn(),
    STEP_UP_REQUIRED_EVENT: 'ludy:stepup',
  };
});

const { HrAddendumPanel } = await import('../src/components/hr-stage6c-panels.tsx');
const { HrAddendumEsignStatusBadge, HrAddendumEsignSyncBar } = await import(
  '../src/components/hr-addendum-esign-panel.tsx'
);

const EMP_ID = '00000000-0000-7000-8000-000000002301';
const TERM_ID = '00000000-0000-7000-8000-000000002302';
const SYNCED_TERM_ID = '00000000-0000-7000-8000-000000002303';
const LE_ID = '00000000-0000-7000-8000-000000002304';
const ENV_PENDING_ID = '00000000-0000-7000-8000-000000002311';
const ENV_COMPLETED_ID = '00000000-0000-7000-8000-000000002312';
const ENV_SYNCED_ID = '00000000-0000-7000-8000-000000002313';
const SEALED_FILE_ID = '00000000-0000-7000-8000-000000002320';

function renderLocale(ui: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  ).replaceAll('&amp;', '&');
}

const SAMPLE_EMPLOYEE: HrEmployee = {
  id: EMP_ID,
  legalEntityId: LE_ID,
  departmentId: null,
  departmentName: 'Nhân sự',
  displayName: 'Nguyễn Thị Minh Ánh',
  jobTitle: 'Trưởng nhóm Nhân sự',
  status: 'active',
  endedOn: null,
  isForeign: false,
  workPermitExempt: false,
  workPermitNumber: null,
  workPermitExpiresOn: null,
  linkedUserId: '00000000-0000-7000-8000-000000002399',
  linkedMemberName: null,
  erased: false,
  contractAlerts: [],
  hasIdentityNumber: true,
  hasAccountNumber: true,
  hasWorkPermitNumber: false,
  current: null,
  address: '12 Nguyễn Huệ, Quận 1',
  identityNumber: '079096001234',
  accountNumber: '001122334455',
  bankCode: 'VCB',
  birthDate: '1996-08-20',
  taxCode: '8001122334',
  insuranceNumber: '7900112233',
  finalizationAuthorizedYears: [],
  employments: [
    {
      id: TERM_ID,
      effectiveFrom: '2026-01-15',
      contractType: 'indefinite',
      contractForm: 'electronic',
      termMonths: null,
      contractEndOn: null,
      fixedTermSequence: null,
      taxResident: true,
      region: 'I',
      payFunction: 'admin',
      payBasis: 'monthly',
      baseWage: '18000000',
      hourlyRate: null,
      pieceRate: null,
      scheduledHoursPerDay: null,
      probationRoleTier: null,
      probationEndOn: null,
      probationWage: null,
    },
  ],
  dependents: [],
};

function makeAddendum(overrides: Partial<HrAddendumView>): HrAddendumView {
  return {
    id: '00000000-0000-7000-8000-000000002350',
    employeeId: EMP_ID,
    employmentId: TERM_ID,
    legalEntityId: LE_ID,
    addendumNumber: 'PL-2026-01',
    effectiveOn: '2026-10-01',
    changeSummary: 'Điều chỉnh lương cơ bản.',
    previousPayRate: '18000000',
    newPayRate: '22000000',
    previousTitle: 'Chuyên viên',
    newTitle: 'Trưởng nhóm',
    status: 'issued',
    issuedAt: '2026-09-20T09:00:00.000Z',
    voidedAt: null,
    voidReason: null,
    signEnvelopeId: null,
    signedPdfFileId: null,
    esignStatus: null,
    syncedEmploymentId: null,
    syncedAt: null,
    createdBy: EMP_ID,
    createdAt: '2026-09-20T09:00:00.000Z',
    updatedAt: '2026-09-20T09:00:00.000Z',
    ...overrides,
  };
}

describe('HR Stage 23 S23-2 addendum eSign bridge UI & i18n (#8479)', () => {
  beforeEach(() => {
    setActiveLocale('vi');
    cache.current.clear();
  });

  it('maintains VI/EN parity with zero em/en dashes and registers all S23-2 command & error keys', () => {
    expect(Object.keys(viMessages.hrEmployees.addendum).sort()).toEqual(
      Object.keys(en.hrEmployees.addendum).sort(),
    );
    expect(Object.keys(viMessages.hrEmployees.addendum.esignStates).sort()).toEqual(
      Object.keys(en.hrEmployees.addendum.esignStates).sort(),
    );
    expect(Object.keys(viMessages.commands.hr.addendum.esign).sort()).toEqual(
      Object.keys(en.commands.hr.addendum.esign).sort(),
    );
    expect(viMessages.commands.hr.addendum.esign.link).toBeTruthy();
    expect(viMessages.commands.hr.addendum.esign.sync).toBeTruthy();
    expect(en.commands.hr.addendum.esign.link).toBeTruthy();
    expect(en.commands.hr.addendum.esign.sync).toBeTruthy();

    const fullSerialized = JSON.stringify({
      vi: viMessages.hrEmployees.addendum,
      en: en.hrEmployees.addendum,
      viCmd: viMessages.commands.hr.addendum.esign,
      enCmd: en.commands.hr.addendum.esign,
    });
    expect(fullSerialized).not.toMatch(/[\u2013\u2014]/u);

    const newKeysSerialized = JSON.stringify({
      vi: {
        esignPending: viMessages.hrEmployees.addendum.esignPending,
        esignCompletedPendingSync: viMessages.hrEmployees.addendum.esignCompletedPendingSync,
        esignSynced: viMessages.hrEmployees.addendum.esignSynced,
        esignStates: viMessages.hrEmployees.addendum.esignStates,
        esignSyncBtn: viMessages.hrEmployees.addendum.esignSyncBtn,
        esignSyncHint: viMessages.hrEmployees.addendum.esignSyncHint,
        esignSyncSummary: viMessages.hrEmployees.addendum.esignSyncSummary,
        esignSyncedAt: viMessages.hrEmployees.addendum.esignSyncedAt,
      },
      en: {
        esignPending: en.hrEmployees.addendum.esignPending,
        esignCompletedPendingSync: en.hrEmployees.addendum.esignCompletedPendingSync,
        esignSynced: en.hrEmployees.addendum.esignSynced,
        esignStates: en.hrEmployees.addendum.esignStates,
        esignSyncBtn: en.hrEmployees.addendum.esignSyncBtn,
        esignSyncHint: en.hrEmployees.addendum.esignSyncHint,
        esignSyncSummary: en.hrEmployees.addendum.esignSyncSummary,
        esignSyncedAt: en.hrEmployees.addendum.esignSyncedAt,
      },
      viCmd: viMessages.commands.hr.addendum.esign,
      enCmd: en.commands.hr.addendum.esign,
    });
    expect(newKeysSerialized).not.toMatch(/[\u2013\u2014<>]/u);

    for (const code of [
      'HR_ADDENDUM_SYNCED_IMMUTABLE',
      'HR_ADDENDUM_ESIGN_NOT_ISSUED',
      'HR_ADDENDUM_ESIGN_ALREADY_LINKED',
      'HR_ADDENDUM_ESIGN_SOURCE_MISMATCH',
      'HR_ADDENDUM_SYNC_CONFLICT',
    ] as const) {
      expect(KERNEL_ERROR_CODES).toContain(code);
      expect(viMessages.kernelErrors.codes[code]).toBeTruthy();
      expect(en.kernelErrors.codes[code]).toBeTruthy();
    }
  });

  it('renders persistent eSign & sync status badges and 1-click sync button in VI and EN', () => {
    const pendingRow = makeAddendum({
      id: '00000000-0000-7000-8000-000000002351',
      addendumNumber: 'PL-PENDING',
      signEnvelopeId: ENV_PENDING_ID,
      esignStatus: 'pending_sign',
    });
    const completedRow = makeAddendum({
      id: '00000000-0000-7000-8000-000000002352',
      addendumNumber: 'PL-SIGNED',
      signEnvelopeId: ENV_COMPLETED_ID,
      esignStatus: 'completed',
      signedPdfFileId: SEALED_FILE_ID,
    });
    const syncedRow = makeAddendum({
      id: '00000000-0000-7000-8000-000000002353',
      addendumNumber: 'PL-SYNCED',
      signEnvelopeId: ENV_SYNCED_ID,
      esignStatus: 'completed',
      signedPdfFileId: SEALED_FILE_ID,
      syncedEmploymentId: SYNCED_TERM_ID,
      syncedAt: '2026-10-01T08:00:00.000Z',
    });

    cache.current.setQueryData(['hr', 'addendum', 'list', { employeeId: EMP_ID }], [pendingRow, completedRow, syncedRow]);
    cache.current.setQueryData(
      [
        'sign',
        'envelope',
        'by_source',
        { sourceKind: 'hr_contract', sourceIds: [pendingRow.id, completedRow.id, syncedRow.id] },
      ],
      { items: [] },
    );

    const htmlVi = renderLocale(<HrAddendumPanel employee={SAMPLE_EMPLOYEE} signEnabled={true} />, 'vi');
    expect(htmlVi).toContain('data-testid="hr-addendum-esign-sync-bar"');
    expect(htmlVi).toContain('data-testid="hr-addendum-esign-sync-btn"');
    expect(htmlVi).toContain('Đồng bộ kết quả ký & cập nhật lương');
    expect(htmlVi).toContain('min-h-11');
    expect(htmlVi).toContain('tabular-nums');
    expect(htmlVi).toContain('Chờ ký eSign');
    expect(htmlVi).toContain('Đã ký xong - Chờ đồng bộ lương');
    expect(htmlVi).toContain('Đã đồng bộ hợp đồng lương');
    expect(htmlVi).not.toMatch(/[\u2013\u2014]/u);

    const htmlEn = renderLocale(<HrAddendumPanel employee={SAMPLE_EMPLOYEE} signEnabled={true} />, 'en');
    expect(htmlEn).toContain('Sync eSign & update salary');
    expect(htmlEn).toContain('Awaiting eSign');
    expect(htmlEn).toContain('Signed - Pending salary sync');
    expect(htmlEn).toContain('Synced to payroll contract');
    expect(htmlEn).not.toMatch(/[\u2013\u2014]/u);

    // Sync bar is suppressed when signEnabled is false.
    const htmlOff = renderLocale(<HrAddendumPanel employee={SAMPLE_EMPLOYEE} signEnabled={false} />, 'vi');
    expect(htmlOff).not.toContain('data-testid="hr-addendum-esign-sync-btn"');

    // Badge handles declined/voided/expired cleanly in both locales, and empty sync bar renders nothing.
    for (const st of ['declined', 'voided', 'expired'] as const) {
      const badgeVi = renderLocale(
        <HrAddendumEsignStatusBadge
          item={makeAddendum({ signEnvelopeId: ENV_PENDING_ID, esignStatus: st })}
        />,
        'vi',
      );
      expect(badgeVi).toContain(viMessages.hrEmployees.addendum.esignStates[st]);
      const badgeEn = renderLocale(
        <HrAddendumEsignStatusBadge
          item={makeAddendum({ signEnvelopeId: ENV_PENDING_ID, esignStatus: st })}
        />,
        'en',
      );
      expect(badgeEn).toContain(en.hrEmployees.addendum.esignStates[st]);
    }

    expect(renderLocale(<HrAddendumEsignSyncBar employeeId={EMP_ID} pendingCount={0} />, 'vi')).toBe('');

    // Terminal declined/voided/expired rows must NOT render the 1-click sync bar.
    const declinedOnly = makeAddendum({
      id: '00000000-0000-7000-8000-000000002354',
      addendumNumber: 'PL-DECLINED',
      signEnvelopeId: ENV_PENDING_ID,
      esignStatus: 'declined',
    });
    cache.current.setQueryData(['hr', 'addendum', 'list', { employeeId: EMP_ID }], [declinedOnly]);
    cache.current.setQueryData(
      ['sign', 'envelope', 'by_source', { sourceKind: 'hr_contract', sourceIds: [declinedOnly.id] }],
      { items: [] },
    );
    const htmlDeclinedOnly = renderLocale(<HrAddendumPanel employee={SAMPLE_EMPLOYEE} signEnabled={true} />, 'vi');
    expect(htmlDeclinedOnly).toContain('Đã từ chối ký eSign');
    expect(htmlDeclinedOnly).not.toContain('data-testid="hr-addendum-esign-sync-bar"');

    // Completed non-pay linked addenda (future scheduled & applied) stay settled without sync bar or Void button.
    const scheduledNonPay = makeAddendum({
      id: '00000000-0000-7000-8000-000000002355',
      addendumNumber: 'PL-TITLE-FUT',
      effectiveOn: '2099-03-01',
      previousPayRate: null,
      newPayRate: null,
      signEnvelopeId: ENV_COMPLETED_ID,
      signedPdfFileId: SEALED_FILE_ID,
      esignStatus: 'completed',
      syncedEmploymentId: null,
      linkedChangeStatus: 'scheduled',
      linkedChangeHasPay: false,
    });
    const appliedNonPay = makeAddendum({
      id: '00000000-0000-7000-8000-000000002356',
      addendumNumber: 'PL-TITLE-APP',
      effectiveOn: '2026-03-01',
      previousPayRate: null,
      newPayRate: null,
      signEnvelopeId: ENV_SYNCED_ID,
      signedPdfFileId: SEALED_FILE_ID,
      esignStatus: 'completed',
      syncedEmploymentId: null,
      linkedChangeStatus: 'applied',
      linkedChangeHasPay: false,
    });
    cache.current.setQueryData(
      ['hr', 'addendum', 'list', { employeeId: EMP_ID }],
      [scheduledNonPay, appliedNonPay],
    );
    cache.current.setQueryData(
      [
        'sign',
        'envelope',
        'by_source',
        { sourceKind: 'hr_contract', sourceIds: [scheduledNonPay.id, appliedNonPay.id] },
      ],
      { items: [] },
    );
    const htmlNonPayVi = renderLocale(<HrAddendumPanel employee={SAMPLE_EMPLOYEE} signEnabled={true} />, 'vi');
    expect(htmlNonPayVi).toContain('data-state="scheduled_no_pay"');
    expect(htmlNonPayVi).toContain('Đã ký xong - Chờ ngày hiệu lực');
    expect(htmlNonPayVi).toContain('data-state="completed_no_pay"');
    expect(htmlNonPayVi).toContain('Đã ký xong - Không thay đổi lương');
    expect(htmlNonPayVi).not.toContain('data-testid="hr-addendum-esign-sync-bar"');
    expect(htmlNonPayVi).not.toContain('data-testid="hr-addendum-void-open"');

    const htmlNonPayEn = renderLocale(<HrAddendumPanel employee={SAMPLE_EMPLOYEE} signEnabled={true} />, 'en');
    expect(htmlNonPayEn).toContain('Signed - Effective on schedule');
    expect(htmlNonPayEn).toContain('Signed - No pay change');
    expect(htmlNonPayEn).not.toContain('data-testid="hr-addendum-esign-sync-bar"');
    expect(htmlNonPayEn).not.toContain('data-testid="hr-addendum-void-open"');
  });
});
