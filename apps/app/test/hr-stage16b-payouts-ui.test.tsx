// SPDX-License-Identifier: AGPL-3.0-only
// SSR UI & i18n tests for Stage 16B (#7407): CTV payouts, live TT111/2013 PIT rules & split-payment warning,
// NAPAS VietQR drawer, TT133/TT99 ledger posting proposal card, command labels, and VI/EN parity.
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  HR_CONTRACTOR_POSTING_REGULATORY_NOTE,
  type HrContractorPayoutSummary,
  type HrContractorPostingResult,
  type HrContractorSummary,
  type HrContractorVietQrResult,
  type LegalEntity,
} from '@ludy/kernel-contract';
import { buildContractorPostingLines, computeContractorPit, vietQrForBank } from '@ludy/l10n-vn';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { formatDate } from '../src/lib/format.ts';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient } = await import('@tanstack/react-query');
  const qc = new QueryClient();
  const makeOrpcProxy = (path: readonly string[] = []): unknown =>
    new Proxy(() => undefined, {
      get(_target, prop) {
        if (typeof prop !== 'string') return undefined;
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: [...path, opts?.input ?? null],
            queryFn: async () => null,
          });
        }
        if (prop === 'key') {
          return () => [...path];
        }
        return makeOrpcProxy([...path, prop]);
      },
    });
  return {
    queryClient: qc,
    orpc: makeOrpcProxy(),
    client: {},
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
  };
});

const { HrContractorsWorkspace } = await import('../src/components/hr-contractors-workspace.tsx');
const { HrContractorPayoutsPanel } = await import('../src/components/hr-contractor-payouts-panel.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { queryClient } = await import('../src/lib/api.ts');

const ENTITIES: LegalEntity[] = [
  {
    id: '00000000-0000-7000-8000-000000000001',
    name: 'Cong ty TNHH Ludy Viet Nam',
    taxCode: '0312345678',
    kind: 'company',
    parentId: null,
    isDefault: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
];

const SAMPLE_CONTRACTOR: HrContractorSummary = {
  id: '00000000-0000-7000-8000-000000000101',
  legalEntityId: ENTITIES[0]!.id,
  displayName: 'Le Thi Thanh Mai',
  residencyStatus: 'resident',
  serviceCategory: 'Thiet ke UI/UX',
  email: 'mai@example.test',
  phone: '0901234567',
  bankCode: 'VCB',
  bankAccountMasked: '****',
  hasNationalId: true,
  hasTaxCode: true,
  hasBankAccount: true,
  status: 'active',
  endedOn: null,
  erased: false,
  erasedAt: null,
  notes: null,
  activeCommitmentYears: [2026],
  latestPayoutDate: '2026-03-15',
  retentionUntil: null,
  createdAt: '2026-01-10T00:00:00.000Z',
};

const SAMPLE_PAYOUTS: HrContractorPayoutSummary[] = [
  {
    id: '00000000-0000-7000-8000-000000000301',
    legalEntityId: ENTITIES[0]!.id,
    contractorId: SAMPLE_CONTRACTOR.id,
    contractorName: SAMPLE_CONTRACTOR.displayName,
    contractorResidencyStatus: 'resident',
    contractorBankCode: 'VCB',
    contractorBankAccountMasked: '****',
    contractorHasBankAccount: true,
    contractorHasTaxCode: true,
    contractorErased: false,
    payoutMonth: '2026-03',
    payoutDate: '2026-03-15',
    description: 'Thiet ke giao dien mobile Q1',
    costFunction: 'sales',
    grossAmount: '5000000',
    pitRate: '0.1000',
    pitAmount: '500000',
    netAmount: '4500000',
    exemptionCommitmentId: null,
    splitPaymentWarning: false,
    status: 'approved',
    approvedBy: '00000000-0000-7000-8000-000000000010',
    approvedAt: '2026-03-15T10:00:00.000Z',
    paidOn: null,
    paymentMethod: 'bank',
    financeProposalId: null,
    financeProposalStatus: null,
    notes: null,
    createdAt: '2026-03-15T09:00:00.000Z',
  },
  {
    id: '00000000-0000-7000-8000-000000000302',
    legalEntityId: ENTITIES[0]!.id,
    contractorId: SAMPLE_CONTRACTOR.id,
    contractorName: SAMPLE_CONTRACTOR.displayName,
    contractorResidencyStatus: 'resident',
    contractorBankCode: 'VCB',
    contractorBankAccountMasked: '****',
    contractorHasBankAccount: true,
    contractorHasTaxCode: true,
    contractorErased: false,
    payoutMonth: '2026-03',
    payoutDate: '2026-03-20',
    description: 'Chinh sua bo icon dot 2',
    costFunction: 'admin',
    grossAmount: '1500000',
    pitRate: '0.0000',
    pitAmount: '0',
    netAmount: '1500000',
    exemptionCommitmentId: null,
    splitPaymentWarning: true,
    status: 'draft',
    approvedBy: null,
    approvedAt: null,
    paidOn: null,
    paymentMethod: 'bank',
    financeProposalId: null,
    financeProposalStatus: null,
    notes: null,
    createdAt: '2026-03-20T09:00:00.000Z',
  },
  {
    id: '00000000-0000-7000-8000-000000000303',
    legalEntityId: ENTITIES[0]!.id,
    contractorId: SAMPLE_CONTRACTOR.id,
    contractorName: SAMPLE_CONTRACTOR.displayName,
    contractorResidencyStatus: 'resident',
    contractorBankCode: 'VCB',
    contractorBankAccountMasked: '****',
    contractorHasBankAccount: true,
    contractorHasTaxCode: true,
    contractorErased: false,
    payoutMonth: '2026-03',
    payoutDate: '2026-03-22',
    description: 'Hoan thien bo tai lieu da chi',
    costFunction: 'admin',
    grossAmount: '2500000',
    pitRate: '0.1000',
    pitAmount: '250000',
    netAmount: '2250000',
    exemptionCommitmentId: null,
    splitPaymentWarning: false,
    status: 'paid',
    approvedBy: '00000000-0000-7000-8000-000000000010',
    approvedAt: '2026-03-22T10:00:00.000Z',
    paidOn: '2026-03-23',
    paymentMethod: 'bank',
    financeProposalId: null,
    financeProposalStatus: null,
    notes: null,
    createdAt: '2026-03-22T09:00:00.000Z',
  },
];

const SAMPLE_VIETQR: HrContractorVietQrResult = {
  payoutId: SAMPLE_PAYOUTS[0]!.id,
  contractorId: SAMPLE_CONTRACTOR.id,
  displayName: SAMPLE_CONTRACTOR.displayName,
  payoutMonth: '2026-03',
  bankCode: 'VCB',
  bankShortName: 'Vietcombank',
  napasBin: '970436',
  maskedAccount: '******4567',
  accountNumber: '0071001234567',
  amount: '4500000',
  memo: 'CTV202603',
  status: 'ready',
  qrPayload: vietQrForBank('VCB', { accountNumber: '0071001234567', amount: '4500000', memo: 'CTV202603' }),
};

const SAMPLE_POSTING: HrContractorPostingResult = {
  proposalId: '00000000-0000-7000-8000-000000000901',
  legalEntityId: ENTITIES[0]!.id,
  payoutMonth: '2026-03',
  postingDate: '2026-03-31',
  regime: 'tt99',
  payableAccount: '3388',
  payoutCount: 1,
  grossTotal: '5000000',
  pitTotal: '500000',
  netTotal: '4500000',
  lines: [
    { account: '6417', debit: '5000000', credit: '0' },
    { account: '3335', debit: '0', credit: '500000' },
    { account: '3388', debit: '0', credit: '4500000' },
  ],
  regulatoryNote: HR_CONTRACTOR_POSTING_REGULATORY_NOTE,
};

function renderWithLocale(locale: 'vi' | 'en', node: ReactNode): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>,
  );
}

describe('HR Stage 16B contractor payouts, VietQR & ledger posting UI (#7407)', () => {
  it('has complete vi/en parity for payouts, command labels, and new HR_CONTRACTOR_* error codes', () => {
    expect(Object.keys(viMessages.hrPayroll.contractors.payouts).sort()).toEqual(
      Object.keys(en.hrPayroll.contractors.payouts).sort(),
    );
    expect(Object.keys(viMessages.hrPayroll.contractors.payouts.status).sort()).toEqual(
      Object.keys(en.hrPayroll.contractors.payouts.status).sort(),
    );
    expect(Object.keys(viMessages.hrPayroll.contractors.payouts.costFunctions).sort()).toEqual(
      Object.keys(en.hrPayroll.contractors.payouts.costFunctions).sort(),
    );
    expect(Object.keys(viMessages.hrPayroll.contractors.payouts.vietqrStatus).sort()).toEqual(
      Object.keys(en.hrPayroll.contractors.payouts.vietqrStatus).sort(),
    );
    expect(Object.keys(viMessages.hrPayroll.contractors.payouts.payables).sort()).toEqual(
      Object.keys(en.hrPayroll.contractors.payouts.payables).sort(),
    );

    const newErrorCodes = [
      'HR_CONTRACTOR_PAYOUT_NOT_FOUND',
      'HR_CONTRACTOR_PAYOUT_INVALID_STATE',
      'HR_CONTRACTOR_PAYOUT_NOT_APPROVED',
      'HR_CONTRACTOR_PAYOUT_HAS_PROPOSAL',
      'HR_CONTRACTOR_PAYOUT_NOTHING_TO_POST',
      'HR_CONTRACTOR_POSTING_ALREADY_PROPOSED',
    ] as const;
    for (const code of newErrorCodes) {
      expect(viMessages.kernelErrors.codes[code]).toBeTruthy();
      expect(en.kernelErrors.codes[code]).toBeTruthy();
    }
  });

  it('computes deterministic TT111/2013 PIT and TT133/TT99 posting lines cleanly', () => {
    expect(
      computeContractorPit({
        grossAmount: '1500000',
        residencyStatus: 'resident',
        hasTaxCode: false,
        activeCommitmentId: null,
        existingMonthlyNonVoidGross: '600000',
      }),
    ).toMatchObject({ pitRate: '0.0000', pitAmount: '0', netAmount: '1500000', splitPaymentWarning: true });

    expect(
      computeContractorPit({
        grossAmount: '5000000',
        residencyStatus: 'non_resident',
        hasTaxCode: true,
        activeCommitmentId: 'ignored',
        existingMonthlyNonVoidGross: '0',
      }),
    ).toMatchObject({ pitRate: '0.2000', pitAmount: '1000000', netAmount: '4000000', exemptionCommitmentId: null });

    const tt99 = buildContractorPostingLines({
      regime: 'tt99',
      payableChoice: '1121',
      items: [{ costFunction: 'admin', grossAmount: '4000000', pitAmount: '400000', netAmount: '3600000' }],
    });
    expect(tt99.payableAccount).toBe('112');
    expect(tt99.lines).toEqual([
      { account: '6427', debit: '4000000', credit: '0' },
      { account: '3335', debit: '0', credit: '400000' },
      { account: '112', debit: '0', credit: '3600000' },
    ]);
  });

  it('renders empty state, payouts table with split warning, VietQR SVG drawer, and TT99 posting result in vi and en', () => {
    queryClient.clear();
    queryClient.setQueryData(['org', 'get', null], { role: 'owner' });
    queryClient.setQueryData(['legalEntities', 'list', null], ENTITIES);
    queryClient.setQueryData(['hr', 'contractors', 'list', { status: 'active', limit: 100 }], [SAMPLE_CONTRACTOR]);

    const emptyHtml = renderWithLocale(
      'vi',
      <HrContractorPayoutsPanel
        contractors={[SAMPLE_CONTRACTOR]}
        entities={ENTITIES}
        defaultEntityId={ENTITIES[0]!.id}
        initialPayoutsOverride={[]}
      />,
    );
    expect(emptyHtml).toContain('hr-contractor-payouts-panel');
    expect(emptyHtml).toContain(viMessages.hrPayroll.contractors.payouts.emptyTitle);
    expect(emptyHtml).toContain('max-md:min-h-11');

    const populatedVi = renderWithLocale(
      'vi',
      <HrContractorsWorkspace
        initialPayoutsOverride={SAMPLE_PAYOUTS}
        initialVietQrOverride={SAMPLE_VIETQR}
        initialPostingOverride={SAMPLE_POSTING}
      />,
    );
    expect(populatedVi).toContain('Thiet ke giao dien mobile Q1');
    expect(populatedVi).toContain(formatDate('2026-03-15', 'vi'));
    expect(populatedVi).toContain(`hr-ctv-payout-split-badge-${SAMPLE_PAYOUTS[1]!.id}`);
    expect(populatedVi).toContain(`hr-ctv-payout-vietqr-${SAMPLE_PAYOUTS[0]!.id}`);
    expect(populatedVi).toContain(`hr-ctv-payout-vietqr-${SAMPLE_PAYOUTS[2]!.id}`);
    expect(populatedVi).not.toContain(`hr-ctv-payout-mark-paid-${SAMPLE_PAYOUTS[2]!.id}`);
    expect(populatedVi).not.toContain(`hr-ctv-payout-void-${SAMPLE_PAYOUTS[2]!.id}`);
    expect(populatedVi).toContain('hr-ctv-vietqr-svg');
    expect(populatedVi).toContain('CTV202603');
    expect(populatedVi).toContain('hr-ctv-posting-result');
    expect(populatedVi).toContain('TT99');
    expect(populatedVi).toContain('Lưu ý tham chiếu');
    expect(populatedVi).not.toContain('#2535');

    const previewLoadingHtml = renderWithLocale(
      'vi',
      <HrContractorPayoutsPanel
        contractors={[SAMPLE_CONTRACTOR]}
        entities={ENTITIES}
        defaultEntityId={ENTITIES[0]!.id}
        initialFormOpenOverride
        initialGrossAmountOverride="1500000"
      />,
    );
    expect(previewLoadingHtml).toContain('data-testid="hr-ctv-payout-preview-loading"');
    expect(previewLoadingHtml).toContain('role="status"');
    expect(previewLoadingHtml).not.toContain('hr-ctv-payout-live-preview');

    const populatedEn = renderWithLocale(
      'en',
      <HrContractorsWorkspace
        initialPayoutsOverride={SAMPLE_PAYOUTS}
        initialVietQrOverride={SAMPLE_VIETQR}
        initialPostingOverride={SAMPLE_POSTING}
      />,
    );
    const populatedEnNormalized = populatedEn.replaceAll('&gt;', '>').replaceAll('&amp;', '&');
    expect(populatedEnNormalized).toContain(en.hrPayroll.contractors.payouts.title);
    expect(populatedEnNormalized).toContain(formatDate('2026-03-15', 'en'));
    expect(populatedEnNormalized).toContain(en.hrPayroll.contractors.payouts.splitWarningBadge);
    expect(populatedEnNormalized).toContain('hr-ctv-vietqr-svg');
  });
});
