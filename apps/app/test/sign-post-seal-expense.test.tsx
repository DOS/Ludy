// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR component tests for Issue #13040 Wave 54B (Slice 190):
//   - Vendor Bill / Lease Payable (AP) prefill & contract subtype detection
//   - Exact decimal.js (@ludy/l10n-vn) PIT preview per payout (Decree 253/2026/ND-CP, Art. 50.2, #13153)
//   - Real matched KYC extractedNationalIds (CCCD), personal 10-digit MST, company & HKD guards
//   - 1-click recurring rent / retainer / PIT reminder task payload & cross-locale deduplication
//   - PostSealBridgeCard & PostSealExpenseCard SSR rendering (AI-off, Vy ProposalSurface, hr/meeting exclusion, VI/EN i18n)
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  SignEnvelopeObligationRecordContract,
  SignKycAttachmentSlotContract,
  SignPostSealDraftResult,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { activeLocale, catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import {
  buildExpenseReminderTaskInput,
  buildPostSealExpensePrefill,
  computeFreelancerPitPreview,
  detectPostSealExpenseKind,
  expenseReminderMarker,
  findExistingExpenseReminderTask,
  formatExpensePrefillClipboardText,
  isPostSealExpenseEligible,
  resolveExpensePaymentDueDate,
  resolveVendorTaxCode,
  type FreelancerPitFacts,
  VN_FREELANCER_PIT_LEGAL_REF,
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
        completedAt: null,
        proposedByAi: false,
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

function makeMatchedKycSlot(input: {
  documentKind?: 'cccd' | 'dkkd' | 'poa' | 'other';
  signerName?: string;
  expectedEntityName?: string | null;
  expectedSignerName?: string | null;
  expectedTaxCode?: string | null;
  extractedTaxCodes?: string[];
  extractedNationalIds?: string[];
  fieldLabel?: string | null;
  filename?: string;
}): SignKycAttachmentSlotContract {
  const docKind = input.documentKind ?? (input.extractedNationalIds?.length ? 'cccd' : 'dkkd');
  return {
    fieldId: '01900000-0000-7000-8000-000000000401',
    signerId: '01900000-0000-7000-8000-000000000402',
    signerName: input.signerName ?? input.expectedEntityName ?? 'Bên B',
    signerEmail: null,
    signerRoleLabel: 'Đối tác',
    fieldLabel: input.fieldLabel ?? 'CCCD / GPKD',
    fileId: '01900000-0000-7000-8000-000000000403',
    filename: input.filename ?? 'kyc.pdf',
    contentType: 'application/pdf',
    sizeBytes: 1024,
    fileSha256: 'a'.repeat(64),
    filledAt: '2026-12-26T00:00:00.000Z',
    obligationCounterpartyName: input.expectedEntityName ?? null,
    check: {
      id: '01900000-0000-7000-8000-000000000404',
      envelopeId: '01900000-0000-7000-8000-000000000201',
      fieldId: '01900000-0000-7000-8000-000000000401',
      fileId: '01900000-0000-7000-8000-000000000403',
      fileSha256: 'a'.repeat(64),
      status: 'matched',
      mode: 'deterministic',
      findings: {
        documentKind: docKind,
        mimeType: 'application/pdf',
        sizeBytes: 1024,
        sha256Verified: true,
        pageCount: 1,
        inspectState: 'inspected',
        inspectError: null,
        expectedSignerName: input.expectedSignerName ?? null,
        expectedEntityName: input.expectedEntityName ?? null,
        expectedTaxCode: input.expectedTaxCode ?? null,
        extractedTaxCodes: input.extractedTaxCodes ?? [],
        extractedNationalIds: input.extractedNationalIds ?? [],
        extractedTextPreview: null,
        deterministicChecks: [],
        aiProposal: null,
        manualNote: null,
      },
      checkedBy: '01900000-0000-7000-8000-000000000099',
      checkedAt: '2026-12-26T00:00:00.000Z',
      createdAt: '2026-12-26T00:00:00.000Z',
      updatedAt: '2026-12-26T00:00:00.000Z',
    },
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

  it('classifies freelancer (including 10-digit personal MST & KYC extractedNationalIds), lease, company, and HKD', () => {
    // Individual freelancer with a 10-digit personal MST still gets freelancer_contract + 10% PIT
    expect(
      detectPostSealExpenseKind({
        title: 'Hợp đồng cộng tác viên thiết kế UI',
        vendorName: 'Nguyễn Minh Anh',
        vendorTaxCode: '8012345678',
      }),
    ).toMatchObject({
      kind: 'freelancer_contract',
      isIndividualContractor: true,
    });

    // Individual contractor whose CCCD is in matched KYC extractedNationalIds (even with neutral title)
    const individualKyc = [
      makeMatchedKycSlot({
        expectedEntityName: 'Lê Hoàng Nam',
        extractedNationalIds: ['079095001234'],
      }),
    ];
    expect(
      detectPostSealExpenseKind({
        title: 'Hợp đồng dịch vụ tư vấn',
        vendorName: 'Lê Hoàng Nam',
        vendorTaxCode: null,
        kycItems: individualKyc,
      }),
    ).toMatchObject({
      kind: 'freelancer_contract',
      isIndividualContractor: true,
      detectedCccd: true,
    });

    // Company vendor with 10-digit MST and "thuê ngoài" title stays vendor_contract (NO 10% PIT)
    expect(
      detectPostSealExpenseKind({
        title: 'Hợp đồng thuê ngoài IT',
        vendorName: 'Công ty TNHH Giải pháp Số An Phát',
        vendorTaxCode: '0312345678',
      }),
    ).toMatchObject({
      kind: 'vendor_contract',
      isIndividualContractor: false,
    });

    // Company vendor with no MST and legal-rep CCCD attachment stays vendor_contract (NO 10% PIT)
    expect(
      detectPostSealExpenseKind({
        title: 'Hợp đồng thuê ngoài phát triển phần mềm',
        vendorName: 'Công ty TNHH Giải pháp Số An Phát',
        vendorTaxCode: null,
        kycItems: [
          makeMatchedKycSlot({
            expectedEntityName: 'Công ty TNHH Giải pháp Số An Phát',
            extractedNationalIds: ['079095001234'],
            fieldLabel: 'CCCD người đại diện',
            filename: 'cccd-giam-doc.pdf',
          }),
        ],
      }),
    ).toMatchObject({
      kind: 'vendor_contract',
      isIndividualContractor: false,
      detectedCccd: false,
    });

    // Company without keyword in name ("FPT Software") + 10-digit MST + dkkd KYC containing director's CCCD stays vendor_contract
    expect(
      detectPostSealExpenseKind({
        title: 'Hợp đồng dịch vụ tư vấn',
        vendorName: 'FPT Software',
        vendorTaxCode: '0101234567',
        kycItems: [
          makeMatchedKycSlot({
            documentKind: 'dkkd',
            expectedEntityName: 'FPT Software',
            extractedTaxCodes: ['0101234567'],
            extractedNationalIds: ['079095001234'],
          }),
        ],
      }),
    ).toMatchObject({
      kind: 'vendor_contract',
      isIndividualContractor: false,
      detectedCccd: false,
    });

    // Company without keyword in name ("FPT Software") + "thuê ngoài" title stays vendor_contract even when MST is missing
    expect(
      detectPostSealExpenseKind({
        title: 'Hợp đồng thuê ngoài IT',
        vendorName: 'FPT Software',
        vendorTaxCode: null,
      }),
    ).toMatchObject({
      kind: 'vendor_contract',
      isIndividualContractor: false,
      detectedCccd: false,
    });

    // "thuê nhà thiết kế freelance" and "thuê phóng viên" must NOT misclassify as office_lease
    expect(
      detectPostSealExpenseKind({
        title: 'Hợp đồng thuê nhà thiết kế freelance',
        vendorName: 'Phạm Quốc Huy',
        vendorTaxCode: null,
      }),
    ).toMatchObject({
      kind: 'freelancer_contract',
      isIndividualContractor: true,
    });
    expect(
      detectPostSealExpenseKind({
        title: 'Hợp đồng thuê phóng viên cộng tác',
        vendorName: 'Đặng Minh Thư',
        vendorTaxCode: null,
        kycItems: [
          makeMatchedKycSlot({
            documentKind: 'cccd',
            expectedEntityName: null,
            signerName: 'Đặng Minh Thư',
            extractedNationalIds: ['079095001234'],
          }),
        ],
      }),
    ).toMatchObject({
      kind: 'freelancer_contract',
      isIndividualContractor: true,
      detectedCccd: true,
    });

    // Company without keyword in name ("FPT Software") + 10-digit MST + "thuê ngoài" title stays vendor_contract (NO 10% PIT)
    expect(
      detectPostSealExpenseKind({
        title: 'Hợp đồng thuê ngoài IT',
        vendorName: 'FPT Software',
        vendorTaxCode: '0101234567',
      }),
    ).toMatchObject({
      kind: 'vendor_contract',
      isIndividualContractor: false,
      detectedCccd: false,
    });

    // CCCD slot with expectedEntityName: null belonging to our own director or a company rep does NOT match vendor "FPT Software"
    const repCccdKyc = [
      makeMatchedKycSlot({
        documentKind: 'cccd',
        expectedEntityName: null,
        signerName: 'Nguyễn Giám Đốc',
        extractedNationalIds: ['079095001234'],
      }),
    ];
    expect(
      detectPostSealExpenseKind({
        title: 'Hợp đồng dịch vụ tư vấn',
        vendorName: 'FPT Software',
        vendorTaxCode: null,
        kycItems: repCccdKyc,
      }),
    ).toMatchObject({
      kind: 'vendor_contract',
      isIndividualContractor: false,
      detectedCccd: false,
    });
    expect(
      resolveVendorTaxCode({
        buyerTaxCode: null,
        vendorName: 'FPT Software',
        obligation: makeObligation({ counterpartyTaxCode: null }),
        kycItems: repCccdKyc,
      }),
    ).toEqual({ taxCode: null, kind: null });

    // CCCD slot with expectedEntityName: null matches individual contractor when signerName === vendorName
    const matchedIndividualNullEntityKyc = [
      makeMatchedKycSlot({
        documentKind: 'cccd',
        expectedEntityName: null,
        signerName: 'Lê Hoàng Nam',
        extractedNationalIds: ['079095001234'],
      }),
    ];
    expect(
      detectPostSealExpenseKind({
        title: 'Hợp đồng dịch vụ tư vấn',
        vendorName: 'Lê Hoàng Nam',
        vendorTaxCode: null,
        kycItems: matchedIndividualNullEntityKyc,
      }),
    ).toMatchObject({
      kind: 'freelancer_contract',
      isIndividualContractor: true,
      detectedCccd: true,
    });

    // Household business (HKD) must never trigger individual 10% PIT
    expect(
      detectPostSealExpenseKind({
        title: 'Hợp đồng khoán việc in ấn',
        vendorName: 'Hộ kinh doanh Minh Anh',
        vendorTaxCode: '0312345678',
      }),
    ).toMatchObject({
      kind: 'vendor_contract',
      isIndividualContractor: false,
    });

    // "thuê nhà thầu" with individual CCCD must NOT misclassify as office_lease
    expect(
      detectPostSealExpenseKind({
        title: 'Hợp đồng thuê nhà thầu thi công nội thất',
        vendorName: 'Trần Văn Minh',
        vendorTaxCode: null,
        kycItems: [
          makeMatchedKycSlot({
            expectedEntityName: 'Trần Văn Minh',
            extractedNationalIds: ['079095001234'],
          }),
        ],
      }),
    ).toMatchObject({
      kind: 'freelancer_contract',
      isIndividualContractor: true,
      detectedCccd: true,
    });

    // "cho thuê văn phòng" with individual landlord CCCD classifies as office_lease (NO 10% service PIT)
    expect(
      detectPostSealExpenseKind({
        title: 'Hợp đồng cho thuê văn phòng Quận 3',
        vendorName: 'Nguyễn Thị Hoa',
        vendorTaxCode: null,
        kycItems: [
          makeMatchedKycSlot({
            expectedEntityName: 'Nguyễn Thị Hoa',
            extractedNationalIds: ['079095001234'],
          }),
        ],
      }),
    ).toMatchObject({
      kind: 'office_lease',
      isIndividualContractor: false,
      isRecurringRentOrRetainer: true,
    });
  });

  it('resolves vendor MST or matched KYC extractedNationalIds and rejects mismatched KYC entity', () => {
    const ob = makeObligation({ counterpartyTaxCode: '0312345678' });
    expect(resolveVendorTaxCode({ buyerTaxCode: null, obligation: ob })).toEqual({
      taxCode: '0312345678',
      kind: 'enterprise',
    });
    // Prefers valid parsed code from later candidate over invalid raw string
    expect(resolveVendorTaxCode({ buyerTaxCode: 'N/A', obligation: ob })).toEqual({
      taxCode: '0312345678',
      kind: 'enterprise',
    });
    // Resolves individual 12-digit CCCD from matched, entity-compatible KYC extractedNationalIds
    expect(
      resolveVendorTaxCode({
        buyerTaxCode: null,
        vendorName: 'Nguyễn Minh Anh',
        obligation: makeObligation({ counterpartyTaxCode: null }),
        kycItems: [
          makeMatchedKycSlot({
            expectedEntityName: 'Nguyễn Minh Anh',
            extractedNationalIds: ['079095001234'],
          }),
        ],
      }),
    ).toEqual({ taxCode: '079095001234', kind: 'individual' });

    // Drops matched KYC tax code when KYC entity name differs from vendorName
    expect(
      resolveVendorTaxCode({
        buyerTaxCode: null,
        vendorName: 'Công ty TNHH A',
        obligation: makeObligation({ counterpartyTaxCode: null }),
        kycItems: [
          makeMatchedKycSlot({
            expectedEntityName: 'Công ty TNHH B',
            expectedTaxCode: '0312345678',
            extractedTaxCodes: ['0312345678'],
          }),
        ],
      }),
    ).toEqual({ taxCode: null, kind: null });
  });
});

const SERVICE_PAYOUT: FreelancerPitFacts = {
  classification: 'resident_service',
  election: 'none',
  payoutAmount: '5000000',
  payoutDate: '2026-12-26',
};

function pit(facts: Partial<FreelancerPitFacts> = {}, currency = 'VND') {
  return computeFreelancerPitPreview({ ...SERVICE_PAYOUT, ...facts, currency, isIndividualContractor: true });
}

const NO_FIGURES = { grossVnd: null, pitWithholdingVnd: null, netTransferVnd: null };

describe('PIT preview per payout, Decree 253/2026/ND-CP Art. 50.2 (#13153)', () => {
  it('withholds 10% from 5,000,000 VND per payout and nothing below it', () => {
    expect(VN_FREELANCER_PIT_THRESHOLD_VND).toBe('5000000');
    expect(VN_FREELANCER_PIT_LEGAL_REF).toBe('253/2026/NĐ-CP');

    for (const amount of ['1999999', '2000000', '4999999']) {
      expect(pit({ payoutAmount: amount }), amount).toMatchObject({
        status: 'no_withholding',
        reason: 'below_threshold',
        grossVnd: amount,
        pitWithholdingVnd: '0',
        netTransferVnd: amount,
      });
    }
    expect(pit()).toMatchObject({
      status: 'withhold',
      reason: 'mandatory',
      grossVnd: '5000000',
      pitWithholdingVnd: '500000',
      netTransferVnd: '4500000',
    });
    expect(pit({ payoutAmount: '5000001' })).toMatchObject({
      status: 'withhold',
      pitWithholdingVnd: '500000',
      netTransferVnd: '4500001',
    });
  });

  it('keeps gross = withholding + net with ROUND_HALF_UP and no float drift', () => {
    expect(pit({ payoutAmount: '5000005' }).pitWithholdingVnd).toBe('500001');
    for (const amount of ['5000005', '125000000.50', '90071992547409931']) {
      const preview = pit({ payoutAmount: amount });
      expect(new Decimal(preview.pitWithholdingVnd!).plus(preview.netTransferVnd!).toFixed(0)).toBe(preview.grossVnd);
    }
  });

  it('withholds below the threshold only on request, and not at all with a valid commitment', () => {
    expect(pit({ payoutAmount: '4999999', election: 'individual_request' })).toMatchObject({
      status: 'withhold',
      reason: 'individual_request',
      pitWithholdingVnd: '500000',
      netTransferVnd: '4499999',
    });
    for (const payoutAmount of ['2000000', '20000000']) {
      expect(pit({ payoutAmount, election: 'valid_commitment' })).toMatchObject({
        status: 'no_withholding',
        reason: 'valid_commitment',
        pitWithholdingVnd: '0',
        netTransferVnd: payoutAmount,
      });
    }
  });

  it('gives no figures until the accountant classifies the payout as resident service income', () => {
    expect(pit({ classification: 'unknown' })).toMatchObject({
      status: 'review_required',
      reason: 'unknown_classification',
      ...NO_FIGURES,
    });
    for (const classification of ['employment_3_months_plus', 'nonresident', 'individual_business'] as const) {
      // An election never turns another regime into the 10% rule.
      expect(pit({ classification, election: 'individual_request' }), classification).toMatchObject({
        status: 'review_required',
        reason: classification,
        ...NO_FIGURES,
      });
    }
    expect(
      computeFreelancerPitPreview({ ...SERVICE_PAYOUT, currency: 'VND', isIndividualContractor: false }),
    ).toMatchObject({ status: 'not_applicable', reason: 'not_individual', ...NO_FIGURES });
  });

  it('asks for review on a missing amount, a foreign currency or a missing date', () => {
    for (const payoutAmount of [null, '', '0', '-5000000', 'abc']) {
      expect(pit({ payoutAmount })).toMatchObject({ status: 'review_required', reason: 'missing_amount', ...NO_FIGURES });
    }
    expect(pit({}, 'USD')).toMatchObject({ status: 'review_required', reason: 'non_vnd', ...NO_FIGURES });
    for (const payoutDate of [null, '', '26/12/2026', '2026-13-01', '2026-02-30']) {
      expect(pit({ payoutDate })).toMatchObject({ reason: 'missing_payout_date', ...NO_FIGURES });
    }
  });

  it('gives each payout under review, and a commitment, its own reminder', () => {
    const marker = (facts: Partial<FreelancerPitFacts>) => expenseReminderMarker('env-1', 'SIGN-1', pit(facts));
    const markers = [
      marker({ classification: 'unknown' }),
      marker({ payoutDate: '2026-05-15' }),
      marker({ payoutDate: '2026-06-15' }),
      marker({ payoutAmount: '4000000' }),
      marker({ payoutAmount: '4000000', election: 'valid_commitment' }),
    ];
    for (const one of markers) {
      expect(markers.filter((other) => other.includes(one))).toEqual([one]);
    }
  });

  it('keeps the entered day for the reminder while the payout is under review', () => {
    expect(pit({ payoutDate: '2026-06-30' }).payoutDate).toBe('2026-06-30');
    expect(pit({ payoutAmount: null }).payoutDate).toBe('2026-12-26');
    expect(pit({ payoutDate: '2026-02-30' }).payoutDate).toBeNull();
    expect(pit({ classification: 'unknown' }).payoutDate).toBeNull();
  });

  it('applies from 2026-07-01 and never recalculates earlier payouts', () => {
    expect(pit({ payoutDate: '2026-07-01' }).status).toBe('withhold');
    for (const payoutDate of ['2026-06-30', '2026-01-01']) {
      expect(pit({ payoutDate })).toMatchObject({
        status: 'review_required',
        reason: 'transition_period',
        ...NO_FIGURES,
      });
    }
    expect(pit({ payoutDate: '2025-12-31' })).toMatchObject({
      status: 'review_required',
      reason: 'prior_period',
      ...NO_FIGURES,
    });
  });

  it('uses the payout, never the contract total, for an 8M contract paid as two 4M installments', () => {
    const build = (pitFacts?: Partial<FreelancerPitFacts>) =>
      buildPostSealExpensePrefill({
        envelope: { id: 'env-8m', title: 'Hợp đồng cộng tác viên', createdAt: '2026-12-26T00:00:00.000Z' },
        obligation: null,
        vendorName: 'Nguyễn Minh Anh',
        vendorTaxCode: null,
        contractAmount: '8000000',
        contractCurrency: 'VND',
        pitFacts,
        locale: 'en',
      });

    // The contract amount alone never yields a withholding.
    expect(build().pitPreview.reason).toBe('unknown_classification');
    expect(build({ ...SERVICE_PAYOUT, payoutAmount: null }).pitPreview.reason).toBe('missing_amount');

    for (const payoutDate of ['2026-11-30', '2026-12-31']) {
      const prefill = build({ ...SERVICE_PAYOUT, payoutAmount: '4000000', payoutDate });
      expect(prefill.amount).toBe('8000000');
      expect(prefill.pitPreview).toMatchObject({ status: 'no_withholding', grossVnd: '4000000', pitWithholdingVnd: '0' });
      expect(prefill.accountingEntryHint).not.toContain('3335');
      expect(prefill.deterministicVoucherMemo).not.toContain('PIT');
    }
  });

  it('keeps memo, entry hint, task and clipboard consistent with the status in both languages', () => {
    for (const locale of ['vi', 'en'] as const) {
      const build = (pitFacts?: Partial<FreelancerPitFacts>) => {
        const prefill = buildPostSealExpensePrefill({
          envelope: { id: 'env-sync', title: 'Freelancer design', createdAt: '2026-12-26T00:00:00.000Z' },
          obligation: null,
          vendorName: 'Nguyễn Minh Anh',
          vendorTaxCode: null,
          contractAmount: '15000000',
          contractCurrency: 'VND',
          pitFacts,
          locale,
        });
        const task = buildExpenseReminderTaskInput({
          envelopeId: 'env-sync',
          envelopeTitle: 'Freelancer design',
          prefill,
          slug: 'acme',
          timeZone: 'Asia/Ho_Chi_Minh',
          locale,
        });
        const checklist = (task.checklist ?? []).map((step) => step.text).join('\n');
        return {
          prefill,
          text: [task.title, task.description, checklist, formatExpensePrefillClipboardText(prefill, locale)].join('\n'),
        };
      };

      const review = build();
      expect(review.prefill.pitPreview.status).toBe('review_required');
      expect(review.prefill.accountingEntryHint).not.toContain('3335');
      expect(review.text).toContain(locale === 'vi' ? 'cần kế toán kiểm tra' : 'accountant review required');
      expect(review.text).toContain('253/2026');
      expect(review.text).not.toContain('1500000 VND');

      const withheld = build(SERVICE_PAYOUT);
      expect(withheld.prefill.accountingEntryHint).toContain('3335');
      expect(withheld.prefill.deterministicVoucherMemo).toContain('253/2026');
      expect(withheld.text).toContain('500000 VND');
      expect(withheld.text).toContain('4500000 VND');

      for (const { text } of [review, withheld]) {
        expect(text).not.toMatch(/111\/2013|2[.,]000[.,]000|[\u2013\u2014]/);
      }
    }
  });
});

describe('Wave 54B payment due date, reminder task, and clipboard prefill (#13040)', () => {
  it('resolves due date from payment obligation (ignoring tax filing) and deduplicates tasks across locales', () => {
    const ob = makeObligation({
      obligations: [
        {
          id: 'ob-tax-1',
          title: 'Nộp thuế nhà thầu quý 4',
          dueDate: '2026-12-30',
          status: 'pending',
          completedAt: null,
          proposedByAi: false,
          quoteExcerpt: null,
          pageNumber: null,
        },
        {
          id: 'ob-pay-1',
          title: 'Thanh toán tiền thuê tháng 01/2027',
          dueDate: '2027-01-05',
          status: 'pending',
          completedAt: null,
          proposedByAi: false,
          quoteExcerpt: 'Thanh toán trước ngày 05 hàng tháng',
          pageNumber: 2,
        },
      ],
    });
    expect(
      resolveExpensePaymentDueDate({
        obligation: ob,
        createdAt: '2026-12-26T00:00:00.000Z',
        completedAt: '2026-12-26T01:00:00.000Z',
        depositDueDays: 7,
      }),
    ).toBe('2027-01-05');

    const kyc = [
      makeMatchedKycSlot({
        expectedEntityName: 'Nguyễn Minh Anh',
        extractedNationalIds: ['079095001234'],
      }),
    ];

    const prefill = buildPostSealExpensePrefill({
      envelope: {
        id: '01900000-0000-7000-8000-000000000201',
        title: 'Hợp đồng cộng tác viên thiết kế UI',
        certificateCode: 'SIGN-2026-088',
        createdAt: '2026-12-26T00:00:00.000Z',
        completedAt: '2026-12-26T01:00:00.000Z',
      },
      obligation: makeObligation({
        counterpartyName: 'Nguyễn Minh Anh',
        counterpartyTaxCode: null,
        contractValue: '15000000',
      }),
      kycItems: kyc,
      vendorName: 'Nguyễn Minh Anh',
      vendorTaxCode: null,
      contractAmount: '15000000',
      contractCurrency: 'VND',
      depositDueDays: null,
      pitFacts: { ...SERVICE_PAYOUT, payoutAmount: '15000000' },
      locale: 'vi',
    });

    expect(prefill.vendorTaxCode).toBe('079095001234');
    expect(prefill.vendorTaxCodeKind).toBe('individual');
    expect(prefill.pitPreview.status).toBe('withhold');
    expect(prefill.pitPreview.pitWithholdingVnd).toBe('1500000');
    expect(prefill.pitPreview.netTransferVnd).toBe('13500000');

    const fixedKey = '01900000-0000-7000-8000-000000000999';
    const taskVi = buildExpenseReminderTaskInput({
      envelopeId: '01900000-0000-7000-8000-000000000201',
      envelopeTitle: 'Hợp đồng cộng tác viên thiết kế UI',
      certificateCode: 'SIGN-2026-088',
      prefill,
      slug: 'acme',
      timeZone: 'Asia/Ho_Chi_Minh',
      locale: 'vi',
      idempotencyKey: fixedKey,
    });

    expect(taskVi.idempotencyKey).toBe(fixedKey);
    expect(taskVi.title).toContain('[SIGN-2026-088]');
    expect(taskVi.description).toContain('1500000 VND');
    expect(taskVi.description).toContain('13500000 VND');

    // Cross-locale dedup via stable contract marker
    const found = findExistingExpenseReminderTask(
      [{ id: 'task-1', title: taskVi.title, status: 'todo' }],
      '01900000-0000-7000-8000-000000000201',
      'SIGN-2026-088',
      prefill.pitPreview,
    );
    expect(found?.id).toBe('task-1');

    // Another installment, corrected figures or an earlier review task never hide this payout's task (#13153)
    for (const facts of [{ payoutDate: '2027-01-26' }, { payoutAmount: '14000000' }]) {
      expect(
        findExistingExpenseReminderTask(
          [
            { id: 'task-1', title: taskVi.title, status: 'todo' },
            { id: 'task-review', title: 'Review [SIGN-2026-088] [TNCN/PIT]', status: 'todo' },
          ],
          '01900000-0000-7000-8000-000000000201',
          'SIGN-2026-088',
          pit({ payoutAmount: '15000000', ...facts }),
        ),
      ).toBeNull();
    }
    // and neither a payout's task nor one made under the old rule stands in for a review.
    expect(
      findExistingExpenseReminderTask(
        [
          { id: 'task-old', title: '[Chi phí + 10% TNCN] Thanh toán CTV [SIGN-2026-088]', status: 'todo' },
          { id: 'task-1', title: taskVi.title, status: 'todo' },
          { id: 'task-review', title: 'Review [SIGN-2026-088] [TNCN/PIT]', status: 'todo' },
        ],
        '01900000-0000-7000-8000-000000000201',
        'SIGN-2026-088',
        pit({ classification: 'unknown' }),
      )?.id,
    ).toBe('task-review');
    // The task is due on the entered payout day, not on the first contract date (2027-01-05).
    expect(prefill.paymentDueDate).toBe('2026-12-26');
    expect(taskVi.description).toContain('Hạn thanh toán: 2026-12-26');
    expect(taskVi.description).not.toContain('2027-01-05');

    const clip = formatExpensePrefillClipboardText(prefill, 'vi');
    expect(clip).toContain('Nguyễn Minh Anh');
    expect(clip).toContain('CCCD: 079095001234');
    expect(clip).toContain('Số tiền hợp đồng: 15000000 VND');
    expect(clip).toContain('1500000 VND');
    expect(clip).toContain('13500000 VND');

    // Recurring freelancer retainer: only the entered period payout is used, never the whole contract
    const retainerPrefill = buildPostSealExpensePrefill({
      envelope: {
        id: '01900000-0000-7000-8000-000000000202',
        title: 'Hợp đồng cộng tác viên hàng tháng',
        createdAt: '2026-12-26T00:00:00.000Z',
      },
      obligation: null,
      kycItems: kyc,
      vendorName: 'Nguyễn Minh Anh',
      vendorTaxCode: null,
      contractAmount: '120000000',
      contractCurrency: 'VND',
      depositDueDays: null,
      pitFacts: { ...SERVICE_PAYOUT, payoutAmount: '10000000' },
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
    expect(retainerTask.description).toContain('khấu trừ thuế TNCN 1000000 VND');
    const retainerClip = formatExpensePrefillClipboardText(retainerPrefill, 'vi');
    expect(retainerClip).not.toContain('12000000 VND');
    expect(retainerClip).toContain('khấu trừ thuế TNCN 1000000 VND');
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

  it('renders the PIT review form without figures for a sealed freelancer contract (AI-off & Vy ProposalSurface)', () => {
    const envId = '01900000-0000-7000-8000-000000000302';
    const ob = makeObligation({
      envelopeId: envId,
      counterpartyName: 'Trần Quốc Bảo',
      counterpartyTaxCode: null,
      contractValue: '10000000',
      currency: 'VND',
    });
    const kyc = [
      makeMatchedKycSlot({
        expectedEntityName: 'Trần Quốc Bảo',
        extractedNationalIds: ['079092008899'],
      }),
    ];

    const aiOffHtml = renderWithIntl(
      <PostSealExpenseCard
        slug="acme"
        envelope={{
          id: envId,
          title: 'Hợp đồng cộng tác viên lập trình',
          createdAt: '2026-12-26T00:00:00.000Z',
          completedAt: '2026-12-26T01:00:00.000Z',
        }}
        obligation={ob}
        kycItems={kyc}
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
    expect(aiOffHtml).toContain('post-seal-expense-pit-classification');
    expect(aiOffHtml).toContain('post-seal-expense-pit-review-badge');
    expect(aiOffHtml).not.toContain('post-seal-expense-pit-gross');
    expect(aiOffHtml).not.toContain('post-seal-expense-pit-withholding');
    expect(aiOffHtml).toContain('NĐ 253/2026/NĐ-CP');
    expect(aiOffHtml).not.toContain('111/2013');
    expect(aiOffHtml).toContain('079092008899');
    expect(aiOffHtml).not.toContain('post-seal-expense-vy-surface');

    const aiDraft: SignPostSealDraftResult = {
      ai: 'used',
      invoiceDescription: 'Chi phí dịch vụ lập trình cộng tác viên Trần Quốc Bảo (khấu trừ 10% TNCN)',
      summaryNote: 'Kiểm tra CCCD và chứng từ khấu trừ thuế TNCN trước khi chuyển khoản.',
      contractDirection: 'expense',
      proposedByAi: true,
    };
    const aiOnHtml = renderWithIntl(
      <PostSealExpenseCard
        slug="acme"
        envelope={{
          id: envId,
          title: 'Hợp đồng cộng tác viên lập trình',
          createdAt: '2026-12-26T00:00:00.000Z',
          completedAt: '2026-12-26T01:00:00.000Z',
        }}
        obligation={ob}
        kycItems={kyc}
        vendorName="Trần Quốc Bảo"
        vendorTaxCode={null}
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
          createdAt: '2026-12-26T00:00:00.000Z',
          completedAt: '2026-12-26T01:00:00.000Z',
        }}
        obligation={ob}
        kycItems={kyc}
        vendorName="Trần Quốc Bảo"
        vendorTaxCode={null}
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

  it('keeps a small freelancer contract under review and excludes hr_contract/meeting_minutes', () => {
    const belowHtml = renderWithIntl(
      <PostSealExpenseCard
        slug="acme"
        envelope={{
          id: '01900000-0000-7000-8000-000000000303',
          title: 'Freelancer design contract',
          createdAt: '2026-12-26T00:00:00.000Z',
        }}
        obligation={null}
        kycItems={[
          makeMatchedKycSlot({
            expectedEntityName: 'Le Minh',
            extractedNationalIds: ['079095001122'],
          }),
        ]}
        vendorName="Le Minh"
        vendorTaxCode={null}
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

    expect(belowHtml).toContain('post-seal-expense-pit-review-badge');
    expect(belowHtml).toContain('Accountant review required');
    expect(belowHtml).not.toContain('post-seal-expense-pit-net');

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
      'expensePitLegalBadge',
      'expensePitClassificationLabel',
      'expensePitClassUnknown',
      'expensePitClassResidentService',
      'expensePitClassLongEmployment',
      'expensePitClassNonresident',
      'expensePitClassBusiness',
      'expensePitPayoutAmountLabel',
      'expensePitPayoutAmountHint',
      'expensePitPayoutAmountInvalid',
      'expensePitPayoutDateLabel',
      'expensePitElectionLabel',
      'expensePitElectionNone',
      'expensePitElectionRequest',
      'expensePitElectionCommitment',
      'expensePitReviewBadge',
      'expensePitGrossLabel',
      'expensePitWithholdingLabel',
      'expensePitNetLabel',
      'expensePitDraftNote',
      'expenseVoucherMemoLabel',
      'expenseVyMemoButton',
      'expenseCreateRentReminderButton',
      'expenseCreatePitReminderButton',
      'expenseCreatePitReviewReminderButton',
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
