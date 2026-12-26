// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR component tests for Issue #13040 Wave 54B (Slice 190):
//   - Vendor Bill / Lease Payable (AP) prefill & contract subtype detection
//   - Exact decimal.js (@ludy/l10n-vn) 10% PIT withholding preview (Circular 111/2013/TT-BTC, >= 2,000,000 VND)
//   - 1-click recurring rent / retainer / PIT reminder task payload & idempotency
//   - PostSealBridgeCard & PostSealExpenseCard SSR rendering (AI-off, Vy ProposalSurface, hr/meeting exclusion, VI/EN i18n)
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SignEnvelopeObligationRecordContract, SignPostSealDraftResult } from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { activeLocale, catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import {
  buildExpenseReminderTaskInput,
  buildPostSealExpensePrefill,
  computeFreelancerPitPreview,
  detectPostSealExpenseKind,
  formatExpensePrefillClipboardText,
  isPostSealExpenseEligible,
  resolveExpensePaymentDueDate,
  resolveVendorTaxCode,
  VN_FREELANCER_PIT_CIRCULAR,
  VN_FREELANCER_PIT_THRESHOLD_VND,
} from '../src/features/sign/post-seal-expense.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  modules: ['sign', 'finance'] as string[],
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: testState.modules }),
}));

vi.mock('../src/lib/org-modules.ts', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/org-modules.ts')>('../src/lib/org-modules.ts');
  return {
    ...actual,
    installedModules: () => testState.modules,
  };
});

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'acme' }),
  useNavigate: () => vi.fn(),
  Link: ({ children, to, ...rest }: { children?: unknown; to?: string; [k: string]: unknown }) => (
    <a href={typeof to === 'string' ? to : '#'} {...rest}>
      {children as never}
    </a>
  ),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false } } });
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

const { PostSealBridgeCard } = await import('../src/components/sign/post-seal-bridge-card.tsx');
const { PostSealExpenseCard } = await import('../src/components/sign/post-seal-expense-card.tsx');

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

function makeObligation(
  overrides: Partial<SignEnvelopeObligationRecordContract> = {},
): SignEnvelopeObligationRecordContract {
  return {
    id: '01900000-0000-7000-8000-000000000101',
    orgId: '01900000-0000-7000-8000-000000000001',
    envelopeId: '01900000-0000-7000-8000-000000000201',
    status: 'confirmed',
    counterpartyName: 'Công ty TNHH Cho thuê Văn phòng Sài Gòn',
    counterpartyTaxCode: '0312345678',
    effectiveDate: '2026-12-01',
    expiryDate: '2027-11-30',
    renewalNoticeDays: 30,
    autoRenew: false,
    contractValue: '25000000',
    currency: 'VND',
    obligations: [
      {
        id: 'ob-pay-1',
        title: 'Thanh toán tiền thuê tháng 01/2027',
        dueDate: '2027-01-05',
        status: 'pending',
        quoteExcerpt: 'Thanh toán trước ngày 05 hàng tháng',
        pageNumber: 2,
      },
    ],
    proposal: null,
    promptVersion: null,
    confirmedBy: '01900000-0000-7000-8000-000000000099',
    confirmedAt: '2026-12-26T00:00:00.000Z',
    createdBy: '01900000-0000-7000-8000-000000000099',
    createdAt: '2026-12-26T00:00:00.000Z',
    updatedAt: '2026-12-26T00:00:00.000Z',
    ...overrides,
  };
}

beforeEach(() => {
  testState.modules = ['sign', 'finance'];
  testState.qc.clear();
});

afterEach(() => {
  testState.qc.clear();
  vi.restoreAllMocks();
});

describe('Wave 54B post-seal expense eligibility & subtype detection (#13040)', () => {
  it('strictly excludes hr_contract, meeting_minutes, CRM, unsealed, and non-expense envelopes', () => {
    expect(
      isPostSealExpenseEligible({ status: 'completed', sealStatus: 'sealed', sourceKind: 'standalone' }, 'expense'),
    ).toBe(true);
    expect(
      isPostSealExpenseEligible({ status: 'completed', sealStatus: 'sealed', sourceKind: 'hr_contract' }, 'expense'),
    ).toBe(false);
    expect(
      isPostSealExpenseEligible(
        { status: 'completed', sealStatus: 'sealed', sourceKind: 'meeting_minutes' },
        'expense',
      ),
    ).toBe(false);
    expect(
      isPostSealExpenseEligible({ status: 'completed', sealStatus: 'sealed', sourceKind: 'crm_quote' }, 'expense'),
    ).toBe(false);
    expect(
      isPostSealExpenseEligible({ status: 'completed', sealStatus: 'sealed', sourceKind: 'standalone' }, 'revenue'),
    ).toBe(false);
    expect(
      isPostSealExpenseEligible({ status: 'completed', sealStatus: 'pending', sourceKind: 'standalone' }, 'expense'),
    ).toBe(false);
  });

  it('classifies freelancer_contract, individual CCCD contractor, office_lease, and vendor_contract deterministically', () => {
    expect(
      detectPostSealExpenseKind({
        title: 'Hợp đồng dịch vụ thiết kế',
        templateKind: 'freelancer_contract',
      }),
    ).toMatchObject({
      kind: 'freelancer_contract',
      isIndividualContractor: true,
    });

    expect(
      detectPostSealExpenseKind({
        title: 'Hợp đồng dịch vụ tư vấn',
        vendorTaxCode: '079095001234',
      }),
    ).toMatchObject({
      kind: 'freelancer_contract',
      isIndividualContractor: true,
      detectedCccd: true,
    });

    expect(
      detectPostSealExpenseKind({
        title: 'Hợp đồng thuê văn phòng Quận 1',
        vendorTaxCode: '0312345678',
      }),
    ).toMatchObject({
      kind: 'office_lease',
      isIndividualContractor: false,
      isRecurringRentOrRetainer: true,
    });

    expect(
      detectPostSealExpenseKind({
        title: 'Hợp đồng mua sắm thiết bị văn phòng',
        vendorTaxCode: '0312345678',
      }),
    ).toMatchObject({
      kind: 'vendor_contract',
      isIndividualContractor: false,
    });

    // Enterprise MST must never trigger individual 10% PIT even when title contains "thuê ngoài" / "contractor"
    expect(
      detectPostSealExpenseKind({
        title: 'Hợp đồng thuê ngoài IT',
        vendorTaxCode: '0312345678',
      }),
    ).toMatchObject({
      kind: 'vendor_contract',
      isIndividualContractor: false,
    });

    // Company vendor name with no MST must never trigger individual 10% PIT even with "thuê ngoài" or KYC CCCD label
    expect(
      detectPostSealExpenseKind({
        title: 'Hợp đồng thuê ngoài phát triển phần mềm',
        vendorName: 'Công ty TNHH Giải pháp Số An Phát',
        vendorTaxCode: null,
        kycItems: [
          {
            fieldId: '01900000-0000-7000-8000-000000000401',
            signerId: '01900000-0000-7000-8000-000000000402',
            signerName: 'Nguyễn Văn A',
            signerEmail: null,
            signerRoleLabel: 'Đại diện pháp luật',
            fieldLabel: 'CCCD người đại diện',
            fileId: '01900000-0000-7000-8000-000000000403',
            filename: 'cccd-giam-doc.pdf',
            contentType: 'application/pdf',
            sizeBytes: 1024,
            fileSha256: 'a'.repeat(64),
            filledAt: '2026-12-26T00:00:00.000Z',
            obligationCounterpartyName: null,
            check: null,
          },
        ],
      }),
    ).toMatchObject({
      kind: 'vendor_contract',
      isIndividualContractor: false,
      detectedCccd: false,
    });

    // "thuê nhà thầu" with individual CCCD must NOT misclassify as office_lease
    expect(
      detectPostSealExpenseKind({
        title: 'Hợp đồng thuê nhà thầu thi công nội thất',
        vendorName: 'Trần Văn Minh',
        vendorTaxCode: '079095001234',
      }),
    ).toMatchObject({
      kind: 'freelancer_contract',
      isIndividualContractor: true,
      detectedCccd: true,
    });

    // "cho thuê văn phòng" with individual landlord CCCD must classify as office_lease, not freelancer
    expect(
      detectPostSealExpenseKind({
        title: 'Hợp đồng cho thuê văn phòng Quận 3',
        vendorTaxCode: '079095001234',
      }),
    ).toMatchObject({
      kind: 'office_lease',
      isIndividualContractor: false,
      isRecurringRentOrRetainer: true,
    });

    // Real starter template kind office_house_lease matches office_lease
    expect(
      detectPostSealExpenseKind({
        title: 'Hợp đồng mặt bằng',
        templateKind: 'office_house_lease',
      }),
    ).toMatchObject({
      kind: 'office_lease',
      isIndividualContractor: false,
      isRecurringRentOrRetainer: true,
    });
  });

  it('resolves vendor tax code from buyerTaxCode or obligation.counterpartyTaxCode and rejects mismatched KYC entity', () => {
    const ob = makeObligation({ counterpartyTaxCode: '079095001234' });
    expect(resolveVendorTaxCode({ buyerTaxCode: null, obligation: ob })).toEqual({
      taxCode: '079095001234',
      kind: 'individual',
    });
    expect(resolveVendorTaxCode({ buyerTaxCode: '0312345678', obligation: ob })).toEqual({
      taxCode: '0312345678',
      kind: 'enterprise',
    });
    // Prefers valid parsed code from later candidate over invalid raw string
    expect(resolveVendorTaxCode({ buyerTaxCode: 'N/A', obligation: ob })).toEqual({
      taxCode: '079095001234',
      kind: 'individual',
    });
    // Drops matched KYC tax code when KYC entity name differs from vendorName
    const mismatchedKyc = [
      {
        fieldId: '01900000-0000-7000-8000-000000000411',
        signerId: '01900000-0000-7000-8000-000000000412',
        signerName: 'Bên B',
        signerEmail: null,
        signerRoleLabel: 'Nhà cung cấp',
        fieldLabel: 'GPKD',
        fileId: '01900000-0000-7000-8000-000000000413',
        filename: 'gpkd.pdf',
        contentType: 'application/pdf',
        sizeBytes: 1024,
        fileSha256: 'b'.repeat(64),
        filledAt: '2026-12-26T00:00:00.000Z',
        obligationCounterpartyName: null,
        check: {
          id: '01900000-0000-7000-8000-000000000414',
          status: 'matched' as const,
          findings: {
            expectedEntityName: 'Công ty TNHH B',
            expectedTaxCode: '0312345678',
            extractedTaxCodes: ['0312345678'],
          },
        },
      },
    ];
    expect(
      resolveVendorTaxCode({
        buyerTaxCode: null,
        vendorName: 'Công ty TNHH A',
        obligation: makeObligation({ counterpartyTaxCode: null }),
        kycItems: mismatchedKyc as never,
      }),
    ).toEqual({ taxCode: null, kind: null });
  });
});

describe('Wave 54B exact decimal.js 10% PIT withholding preview (#13040)', () => {
  it('applies Circular 111/2013/TT-BTC 10% PIT strictly at >= 2,000,000 VND with ROUND_HALF_UP and zero float drift', () => {
    expect(VN_FREELANCER_PIT_THRESHOLD_VND).toBe('2000000');
    expect(VN_FREELANCER_PIT_CIRCULAR).toBe('111/2013/TT-BTC');

    // Below threshold: 1,999,999 VND
    expect(
      computeFreelancerPitPreview({
        amount: '1999999',
        currency: 'VND',
        isIndividualContractor: true,
      }),
    ).toMatchObject({
      applicable: false,
      reason: 'below_threshold',
      grossVnd: '1999999',
      pitWithholdingVnd: '0',
      netTransferVnd: '1999999',
    });

    // Exact threshold: 2,000,000 VND -> 200,000 PIT + 1,800,000 net
    expect(
      computeFreelancerPitPreview({
        amount: '2000000',
        currency: 'VND',
        isIndividualContractor: true,
      }),
    ).toMatchObject({
      applicable: true,
      reason: 'applicable',
      grossVnd: '2000000',
      pitWithholdingVnd: '200000',
      netTransferVnd: '1800000',
    });

    // Half-up rounding edge: 2,000,005 VND -> 10% = 200,000.5 -> rounds half up to 200,001, net = 1,799,999
    const halfUp = computeFreelancerPitPreview({
      amount: '2000005',
      currency: 'VND',
      isIndividualContractor: true,
    });
    expect(halfUp).toMatchObject({
      applicable: true,
      grossVnd: '2000005',
      pitWithholdingVnd: '200001',
      netTransferVnd: '1799999',
    });
    expect(new Decimal(halfUp.pitWithholdingVnd!).plus(halfUp.netTransferVnd!).toFixed(0)).toBe(halfUp.grossVnd);

    // Large decimal string: exact conservation pit + net === gross
    const large = computeFreelancerPitPreview({
      amount: '125000000.50',
      currency: 'VND',
      isIndividualContractor: true,
    });
    expect(large.applicable).toBe(true);
    expect(large.grossVnd).toBe('125000001');
    expect(large.pitWithholdingVnd).toBe('12500000');
    expect(large.netTransferVnd).toBe('112500001');
    expect(new Decimal(large.pitWithholdingVnd!).plus(large.netTransferVnd!).toFixed(0)).toBe(large.grossVnd);
  });

  it('skips PIT for non-VND, non-freelancer, and missing/invalid amounts', () => {
    expect(
      computeFreelancerPitPreview({ amount: '5000', currency: 'USD', isIndividualContractor: true }).reason,
    ).toBe('non_vnd');
    expect(
      computeFreelancerPitPreview({ amount: '10000000', currency: 'VND', isIndividualContractor: false }).reason,
    ).toBe('not_freelancer');
    expect(
      computeFreelancerPitPreview({ amount: '0', currency: 'VND', isIndividualContractor: true }).reason,
    ).toBe('missing_amount');
    expect(
      computeFreelancerPitPreview({ amount: '-5000000', currency: 'VND', isIndividualContractor: true }).reason,
    ).toBe('missing_amount');
    expect(
      computeFreelancerPitPreview({ amount: null, currency: 'VND', isIndividualContractor: true }).reason,
    ).toBe('missing_amount');
  });
});

describe('Wave 54B payment due date, reminder task, and clipboard prefill (#13040)', () => {
  it('resolves due date from payment obligation (not tax reporting) and builds reminder task input', () => {
    const ob = makeObligation({
      obligations: [
        {
          id: 'ob-tax-1',
          title: 'Nộp thuế nhà thầu quý 4',
          dueDate: '2026-12-30',
          status: 'pending',
          quoteExcerpt: null,
          pageNumber: null,
        },
        {
          id: 'ob-pay-1',
          title: 'Thanh toán tiền thuê tháng 01/2027',
          dueDate: '2027-01-05',
          status: 'pending',
          quoteExcerpt: 'Thanh toán trước ngày 05 hàng tháng',
          pageNumber: 2,
        },
      ],
    });
    const dueDate = resolveExpensePaymentDueDate({
      obligation: ob,
      createdAt: '2026-12-26T00:00:00.000Z',
      completedAt: '2026-12-26T01:00:00.000Z',
      depositDueDays: 7,
    });
    expect(dueDate).toBe('2027-01-05');

    const prefill = buildPostSealExpensePrefill({
      envelope: {
        id: '01900000-0000-7000-8000-000000000201',
        title: 'Hợp đồng cộng tác viên thiết kế UI',
        certificateCode: 'SIGN-2026-088',
        templateKind: 'freelancer_contract',
        createdAt: '2026-12-26T00:00:00.000Z',
        completedAt: '2026-12-26T01:00:00.000Z',
      },
      obligation: makeObligation({
        counterpartyName: 'Nguyễn Minh Anh',
        counterpartyTaxCode: '079095001234',
        contractValue: '15000000',
      }),
      vendorName: 'Nguyễn Minh Anh',
      vendorTaxCode: null,
      contractAmount: '15000000',
      contractCurrency: 'VND',
      depositDueDays: null,
      locale: 'vi',
    });

    expect(prefill.vendorTaxCode).toBe('079095001234');
    expect(prefill.vendorTaxCodeKind).toBe('individual');
    expect(prefill.pitPreview.applicable).toBe(true);
    expect(prefill.pitPreview.pitWithholdingVnd).toBe('1500000');
    expect(prefill.pitPreview.netTransferVnd).toBe('13500000');
    expect(prefill.deterministicVoucherMemo).toContain('TT 111/2013/TT-BTC');

    const fixedKey = '01900000-0000-7000-8000-000000000999';
    const task1 = buildExpenseReminderTaskInput({
      envelopeId: '01900000-0000-7000-8000-000000000201',
      envelopeTitle: 'Hợp đồng cộng tác viên thiết kế UI',
      certificateCode: 'SIGN-2026-088',
      prefill,
      slug: 'acme',
      timeZone: 'Asia/Ho_Chi_Minh',
      locale: 'vi',
      idempotencyKey: fixedKey,
    });

    expect(task1.idempotencyKey).toBe(fixedKey);
    expect(task1.title).toContain('10% TNCN');
    expect(task1.title).toContain('[SIGN-2026-088]');
    expect(task1.description).toContain('1500000 VND');
    expect(task1.description).toContain('13500000 VND');
    expect(task1.checklist?.length).toBe(3);

    const clip = formatExpensePrefillClipboardText(prefill, 'vi');
    expect(clip).toContain('Nguyễn Minh Anh');
    expect(clip).toContain('CCCD: 079095001234');
    expect(clip).toContain('1500000 VND');
    expect(clip).toContain('13500000 VND');

    // Recurring freelancer retainer: task & clipboard state per-payout 10% rule rather than whole-contract withhold
    const retainerPrefill = buildPostSealExpensePrefill({
      envelope: {
        id: '01900000-0000-7000-8000-000000000202',
        title: 'Hợp đồng cộng tác viên hàng tháng',
        templateKind: 'freelancer_contract',
        createdAt: '2026-12-26T00:00:00.000Z',
      },
      obligation: null,
      vendorName: 'Nguyễn Minh Anh',
      vendorTaxCode: '079095001234',
      contractAmount: '120000000',
      contractCurrency: 'VND',
      depositDueDays: null,
      locale: 'vi',
    });
    expect(retainerPrefill.isRecurringRentOrRetainer).toBe(true);
    const retainerTask = buildExpenseReminderTaskInput({
      envelopeId: '01900000-0000-7000-8000-000000000202',
      envelopeTitle: 'Hợp đồng cộng tác viên hàng tháng',
      prefill: retainerPrefill,
      slug: 'acme',
      timeZone: 'Asia/Ho_Chi_Minh',
      locale: 'vi',
    });
    expect(retainerTask.description).not.toContain('12000000 VND');
    expect(retainerTask.description).toContain('từng đợt chi trả');
    const retainerClip = formatExpensePrefillClipboardText(retainerPrefill, 'vi');
    expect(retainerClip).not.toContain('12000000 VND');
    expect(retainerClip).toContain('từng đợt chi trả');
  });
});

describe('Wave 54B PostSealBridgeCard & PostSealExpenseCard SSR rendering (#13040)', () => {
  it('renders AP Payable prefill instead of Sales E-Invoice for sealed office lease switched to expense', () => {
    const envId = '01900000-0000-7000-8000-000000000301';
    testState.qc.setQueryData(['sign', 'post-seal-state', envId], {
      state: {
        envelopeId: envId,
        contractDirection: 'expense',
        salesInvoiceDraftId: null,
        expenseBillRefId: null,
        projectId: null,
        crmSyncedAt: null,
        opsStatus: 'pending',
        updatedBy: 'user-1',
        updatedAt: '2026-12-26T01:00:00.000Z',
        persisted: true,
      },
    });
    testState.qc.setQueryData(['sign', 'obligation', envId], {
      obligation: makeObligation({ envelopeId: envId }),
      canEdit: true,
    });

    const html = renderWithIntl(
      <PostSealBridgeCard
        slug="acme"
        envelope={{
          id: envId,
          title: 'Hợp đồng thuê văn phòng tầng 5',
          status: 'completed',
          sealStatus: 'sealed',
          sourceKind: 'standalone',
          sourceId: null,
          createdAt: '2026-12-26T00:00:00.000Z',
          completedAt: '2026-12-26T01:00:00.000Z',
        }}
        deposit={null}
        canEdit
      />,
      'vi',
    );

    expect(html).not.toContain('post-seal-create-invoice-btn');
    expect(html).toContain('post-seal-expense-card');
    expect(html).toContain('post-seal-expense-vendor-name');
    expect(html).toContain('0312345678');
    expect(html).toContain('2027-01-05');
    expect(html).toContain('post-seal-expense-reminder-task-btn');
    expect(html).toContain('post-seal-expense-vouchers-link');
    expect(html).toContain('post-seal-expense-vendors-link');
    expect(html).toContain('min-h-11');
    expect(html).toContain('[overflow-wrap:anywhere]');
    expect(html).not.toContain('post-seal-expense-pit-preview');
  });

  it('renders 10% PIT withholding preview for sealed freelancer contract >= 2M VND (AI-off & Vy ProposalSurface)', () => {
    const envId = '01900000-0000-7000-8000-000000000302';
    const ob = makeObligation({
      envelopeId: envId,
      counterpartyName: 'Trần Quốc Bảo',
      counterpartyTaxCode: '079092008899',
      contractValue: '10000000',
      currency: 'VND',
    });

    // AI-off deterministic rendering
    const aiOffHtml = renderWithIntl(
      <PostSealExpenseCard
        slug="acme"
        envelope={{
          id: envId,
          title: 'Hợp đồng cộng tác viên lập trình',
          templateKind: 'freelancer_contract',
          createdAt: '2026-12-26T00:00:00.000Z',
          completedAt: '2026-12-26T01:00:00.000Z',
        }}
        obligation={ob}
        kycItems={[]}
        vendorName="Trần Quốc Bảo"
        vendorTaxCode={null}
        contractAmount="10000000"
        contractCurrency="VND"
        depositDueDays={null}
        persistedExpenseBillRefId={null}
        canEdit
        disabled={false}
        aiDraft={null}
        vyPending={false}
        onRequestVyDraft={vi.fn()}
      />,
      'vi',
    );

    expect(aiOffHtml).toContain('post-seal-expense-pit-preview');
    expect(aiOffHtml).toContain('post-seal-expense-pit-gross');
    expect(aiOffHtml).toContain('post-seal-expense-pit-withholding');
    expect(aiOffHtml).toContain('post-seal-expense-pit-net');
    expect(aiOffHtml).toContain('TT 111/2013/TT-BTC');
    expect(aiOffHtml).toContain('079092008899');
    expect(aiOffHtml).not.toContain('post-seal-expense-vy-surface');

    // Vy AI draft under ProposalSurface (proposedByAi: true)
    const aiDraft: SignPostSealDraftResult = {
      ai: 'ok',
      invoiceDescription: 'Chi phí dịch vụ lập trình cộng tác viên Trần Quốc Bảo (khấu trừ 10% TNCN)',
      summaryNote: 'Kiểm tra CCCD và chứng từ khấu trừ thuế TNCN trước khi chuyển khoản.',
      proposedByAi: true,
    };
    const aiOnHtml = renderWithIntl(
      <PostSealExpenseCard
        slug="acme"
        envelope={{
          id: envId,
          title: 'Hợp đồng cộng tác viên lập trình',
          templateKind: 'freelancer_contract',
          createdAt: '2026-12-26T00:00:00.000Z',
          completedAt: '2026-12-26T01:00:00.000Z',
        }}
        obligation={ob}
        kycItems={[]}
        vendorName="Trần Quốc Bảo"
        vendorTaxCode="079092008899"
        contractAmount="10000000"
        contractCurrency="VND"
        depositDueDays={null}
        persistedExpenseBillRefId={null}
        canEdit
        disabled={false}
        aiDraft={aiDraft}
        vyPending={false}
        onRequestVyDraft={vi.fn()}
      />,
      'vi',
    );

    expect(aiOnHtml).toContain('post-seal-expense-vy-surface');
    expect(aiOnHtml).toContain('post-seal-expense-vy-badge');
    expect(aiOnHtml).toContain('Chi phí dịch vụ lập trình cộng tác viên Trần Quốc Bảo');

    // Non-AI sales fallback (proposedByAi: false) must NOT override deterministic AP voucher memo
    const fallbackDraft: SignPostSealDraftResult = {
      ai: 'budget',
      invoiceDescription: 'Thu tien hop dong ban hang',
      summaryNote: 'Con phai thu du kien',
      proposedByAi: false,
    };
    const fallbackHtml = renderWithIntl(
      <PostSealExpenseCard
        slug="acme"
        envelope={{
          id: envId,
          title: 'Hợp đồng cộng tác viên lập trình',
          templateKind: 'freelancer_contract',
          createdAt: '2026-12-26T00:00:00.000Z',
          completedAt: '2026-12-26T01:00:00.000Z',
        }}
        obligation={ob}
        kycItems={[]}
        vendorName="Trần Quốc Bảo"
        vendorTaxCode="079092008899"
        contractAmount="10000000"
        contractCurrency="VND"
        depositDueDays={null}
        persistedExpenseBillRefId={null}
        canEdit
        disabled={false}
        aiDraft={fallbackDraft}
        vyPending={false}
        onRequestVyDraft={vi.fn()}
      />,
      'vi',
    );
    expect(fallbackHtml).not.toContain('post-seal-expense-vy-surface');
    expect(fallbackHtml).not.toContain('Thu tien hop dong ban hang');
    expect(fallbackHtml).not.toContain('Con phai thu du kien');
    expect(fallbackHtml).toContain('Chi phí dịch vụ cộng tác viên');
  });

  it('renders below-threshold note for freelancer < 2M VND and excludes hr_contract/meeting_minutes', () => {
    const belowHtml = renderWithIntl(
      <PostSealExpenseCard
        slug="acme"
        envelope={{
          id: '01900000-0000-7000-8000-000000000303',
          title: 'Freelancer design',
          templateKind: 'freelancer_contract',
          createdAt: '2026-12-26T00:00:00.000Z',
        }}
        obligation={null}
        kycItems={[]}
        vendorName="Le Minh"
        vendorTaxCode="079095001122"
        contractAmount="1500000"
        contractCurrency="VND"
        depositDueDays={null}
        persistedExpenseBillRefId={null}
        canEdit
        disabled={false}
        aiDraft={null}
        vyPending={false}
        onRequestVyDraft={vi.fn()}
      />,
      'en',
    );

    expect(belowHtml).not.toContain('post-seal-expense-pit-preview');
    expect(belowHtml).toContain('post-seal-expense-pit-below-threshold');

    for (const sourceKind of ['hr_contract', 'meeting_minutes'] as const) {
      const html = renderWithIntl(
        <PostSealBridgeCard
          slug="acme"
          envelope={{
            id: `env-${sourceKind}`,
            title: 'Confidential',
            status: 'completed',
            sealStatus: 'sealed',
            sourceKind,
            sourceId: null,
            createdAt: '2026-12-26T00:00:00.000Z',
          }}
          deposit={null}
          canEdit
        />,
        'vi',
      );
      expect(html).toBe('');
    }
  });

  it('keeps all Wave 54B VI and EN i18n keys in sync with zero em/en dashes', () => {
    const viBridge = catalog('vi').sign.postSealBridge as Record<string, string>;
    const enBridge = catalog('en').sign.postSealBridge as Record<string, string>;
    const keys = [
      'expenseCardTitle',
      'expenseCardSubtitle',
      'expenseKindLeaseBadge',
      'expenseKindFreelancerBadge',
      'expenseKindVendorBadge',
      'expenseVendorNameLabel',
      'expenseVendorTaxCodeLabel',
      'expenseVendorCccdLabel',
      'expenseAmountLabel',
      'expenseDueDateLabel',
      'expenseEntryHintLabel',
      'expenseValueMissing',
      'expensePitTitle',
      'expensePitRecurringTitle',
      'expensePitCircularBadge',
      'expensePitGrossLabel',
      'expensePitWithholdingLabel',
      'expensePitNetLabel',
      'expensePitNote',
      'expensePitRecurringNote',
      'expensePitBelowThresholdNote',
      'expenseVoucherMemoLabel',
      'expenseVyMemoButton',
      'expenseCreateRentReminderButton',
      'expenseCreatePitReminderButton',
      'expenseCreateRecurringReminderButton',
      'expenseCreatePaymentReminderButton',
      'expenseReminderCreatedToast',
      'expenseReminderRecurringCreatedToast',
      'expenseReminderDuplicateToast',
      'expenseReminderAlreadyTrackedBadge',
      'expenseOpenReminderTaskLink',
      'expenseCopyPrefillButton',
      'expenseCopiedButton',
      'expenseCopiedToast',
      'expenseCopyUnavailableToast',
      'expenseOpenVouchersLink',
      'expenseOpenVendorsLink',
      'persistedExpenseRecordedNote',
    ] as const;

    for (const key of keys) {
      expect(viBridge[key], `vi.${key}`).toBeTruthy();
      expect(enBridge[key], `en.${key}`).toBeTruthy();
      expect(viBridge[key]).not.toMatch(/[\u2013\u2014]/);
      expect(enBridge[key]).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
