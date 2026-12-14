// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Slice 83 (Wave 22 package C, #8587): sender-side signer dry-run simulator.
// Covers role switching (Signer, Approver, CC), Desktop vs Phone 375 px viewport, VI/EN preview language,
// conditional visibility, live Decimal formulas & pricing table totals, required field & attachment readiness,
// gate preview badges (passcode / Email OTP / VietQR deposit), deterministic flow checks, confidential source
// refusal (hr_contract, meeting_minutes), and i18n catalog shape & dash hygiene.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi as vitest } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  DRY_RUN_PHONE_WIDTH_PX,
  buildInitialDryRunSamples,
  formatDryRunFormulaValue,
  formatDryRunVnd,
  isDryRunConfidentialSource,
  normalizeDryRunLanguage,
  runDryRunDeterministicFlowCheck,
  simulateDryRunForRole,
  type DryRunDepositInput,
  type DryRunDocumentInput,
  type DryRunFieldInput,
  type DryRunRoleInput,
} from '../src/lib/sign-signer-dry-run.ts';

const aiState = vitest.hoisted(() => ({
  status: 'ready' as 'ready' | 'off' | 'budgetStop',
}));

vitest.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({
    status: aiState.status,
    resetAt: null,
    percent: null,
  }),
}));

vitest.mock('../src/lib/api-base.ts', () => ({
  apiBase: () => 'http://localhost',
  apiUrl: (path: string) => path,
  rpcUrl: () => 'http://localhost/api/rpc',
}));

vitest.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    queryClient: new QC({ defaultOptions: { queries: { retry: false } } }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => 'acme',
  };
});

const signApiMock = vitest.hoisted(() => ({
  suggestTemplateFields: vitest.fn(),
  suggestAiLogic: vitest.fn(),
  checkIntake: vitest.fn(),
}));

vitest.mock('../src/lib/sign-api.ts', () => ({ signApi: signApiMock }));

const { SignSignerDryRunView } = await import(
  '../src/components/sign/sign-signer-dry-run-dialog.tsx'
);

const DASH_RE = /[\u2013\u2014]/;

function uid(n: number): string {
  return `01950000-0000-7000-8000-${String(n).padStart(12, '0')}`;
}

const DOCS: readonly DryRunDocumentInput[] = [
  { id: uid(1), docIndex: 1, title: 'Hợp đồng dịch vụ', pageCount: 2 },
];

const ROLES: readonly DryRunRoleInput[] = [
  {
    id: uid(10),
    roleKey: 'party_b',
    signerRole: 'signer',
    roleLabel: 'Bên B',
    name: 'Công ty Minh Phát',
    routingOrder: 1,
    deliveryMode: 'email',
    requireEmailOtp: true,
    hasPasscode: true,
    passcodeHint: '4 số cuối SĐT',
    email: 'minhphat@example.vn',
    phone: '+84 901 234 567',
  },
  {
    id: uid(11),
    roleKey: 'approver_1',
    signerRole: 'approver',
    roleLabel: 'Kế toán trưởng',
    name: 'Trần Thu Hà',
    routingOrder: 2,
    deliveryMode: 'email',
    requireEmailOtp: false,
  },
  {
    id: uid(12),
    roleKey: 'cc_1',
    signerRole: 'cc',
    roleLabel: 'Pháp chế',
    name: 'Lê Hoàng',
    routingOrder: 3,
    deliveryMode: 'email',
    requireEmailOtp: false,
  },
];

function makeContractFields(): DryRunFieldInput[] {
  return [
    {
      id: uid(101),
      signerId: uid(10),
      documentId: uid(1),
      fieldKey: 'can_hoa_don',
      fieldType: 'checkbox',
      pageNumber: 1,
      xNorm: 0.1,
      yNorm: 0.2,
      label: 'Xuất hóa đơn GTGT',
      required: false,
    },
    {
      id: uid(102),
      signerId: uid(10),
      documentId: uid(1),
      fieldKey: 'ma_so_thue',
      fieldType: 'text',
      pageNumber: 1,
      xNorm: 0.1,
      yNorm: 0.28,
      label: 'Mã số thuế đơn vị',
      required: true,
      condition: {
        mode: 'all',
        rules: [{ fieldKey: 'can_hoa_don', op: 'is_checked' }],
      },
    },
    {
      id: uid(103),
      signerId: uid(10),
      documentId: uid(1),
      fieldKey: 'don_gia',
      fieldType: 'number',
      pageNumber: 1,
      xNorm: 0.1,
      yNorm: 0.36,
      label: 'Đơn giá',
      required: true,
      valueText: '1250000',
    },
    {
      id: uid(104),
      signerId: uid(10),
      documentId: uid(1),
      fieldKey: 'so_luong',
      fieldType: 'number',
      pageNumber: 1,
      xNorm: 0.4,
      yNorm: 0.36,
      label: 'Số lượng',
      required: true,
      valueText: '2',
    },
    {
      id: uid(105),
      signerId: uid(10),
      documentId: uid(1),
      fieldKey: 'tong_cong',
      fieldType: 'formula',
      pageNumber: 1,
      xNorm: 0.1,
      yNorm: 0.44,
      label: 'Tổng thanh toán sau thuế',
      required: false,
      formula: {
        expression: 'ROUND(don_gia * so_luong + VAT(don_gia * so_luong, 8), 0)',
        decimals: 0,
        currency: 'VND',
      },
    },
    {
      id: uid(106),
      signerId: uid(10),
      documentId: uid(1),
      fieldKey: 'giay_phep',
      fieldType: 'attachment',
      pageNumber: 2,
      xNorm: 0.1,
      yNorm: 0.5,
      label: 'Giấy phép kinh doanh',
      required: true,
    },
    {
      id: uid(107),
      signerId: uid(10),
      documentId: uid(1),
      fieldKey: 'chu_ky_b',
      fieldType: 'signature',
      pageNumber: 2,
      xNorm: 0.6,
      yNorm: 0.75,
      label: null,
      required: true,
    },
  ];
}

function renderSsr(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  aiState.status = 'ready';
  vitest.clearAllMocks();
});

describe('Slice 83 pure dry-run simulation: roles, conditional logic, Decimal formulas & pricing tables', () => {
  it('switches cleanly between Signer, Approver (no signature required), and CC (read-only copy)', () => {
    const fields = makeContractFields();
    const samples = buildInitialDryRunSamples(fields);
    const deposit: DryRunDepositInput = {
      amountMode: 'formula',
      amount: null,
      formulaFieldKey: 'tong_cong',
      depositPercent: 30,
      memoToken: 'COC2026',
      dueDays: 3,
    };

    const signerSim = simulateDryRunForRole({
      roles: ROLES,
      activeRoleId: uid(10),
      fields,
      documents: DOCS,
      fallbackTitle: 'Hợp đồng dịch vụ',
      routingMode: 'sequential',
      sourceKind: 'standalone',
      deposit,
      samples,
      previewLanguage: 'vi',
    });

    expect(signerSim.ceremonyMode).toBe('signer');
    expect(signerSim.isApproverWithoutSignature).toBe(false);
    // Conditional ma_so_thue starts hidden while can_hoa_don is unchecked
    expect(signerSim.hiddenFields.map((f) => f.fieldKey)).toEqual(['ma_so_thue']);
    expect(signerSim.visibleFields).toHaveLength(6);
    // 1,250,000 * 2 = 2,500,000; + 8% VAT (200,000) = 2,700,000 VND; 30% deposit = 810,000 VND
    const formulaField = signerSim.visibleFields.find((f) => f.fieldKey === 'tong_cong');
    expect(formulaField?.computedFormulaRaw).toBe('2700000');
    expect(formulaField?.computedFormulaFormatted).toBe('2.700.000 VND');
    expect(signerSim.depositPreview?.rawAmount).toBe('810000');
    expect(signerSim.depositPreview?.formattedAmount).toBe('810.000 VND');
    expect(signerSim.gates.map((g) => g.kind)).toEqual([
      'passcode',
      'email_otp',
      'zalo_phone',
      'vietqr_deposit',
    ]);
    // Attachment + signature still unfilled, so not ready yet
    expect(signerSim.missingRequiredCount).toBe(2);
    expect(signerSim.requiredAttachmentCount).toBe(1);
    expect(signerSim.filledAttachmentCount).toBe(0);
    expect(signerSim.readyToComplete).toBe(false);

    // Approver with 0 signature fields: ready to approve without needing a signature box
    const approverSim = simulateDryRunForRole({
      roles: ROLES,
      activeRoleId: uid(11),
      fields,
      documents: DOCS,
      fallbackTitle: 'Hợp đồng dịch vụ',
      routingMode: 'sequential',
      sourceKind: 'standalone',
      deposit,
      samples,
      previewLanguage: 'vi',
    });
    expect(approverSim.ceremonyMode).toBe('approver');
    expect(approverSim.isApproverWithoutSignature).toBe(true);
    expect(approverSim.readyToComplete).toBe(true);

    // CC recipient: zero fields, zero gates, zero deposit prompt, read-only copy mode
    const ccSim = simulateDryRunForRole({
      roles: ROLES,
      activeRoleId: uid(12),
      fields,
      documents: DOCS,
      fallbackTitle: 'Hợp đồng dịch vụ',
      routingMode: 'sequential',
      sourceKind: 'standalone',
      deposit,
      samples,
      previewLanguage: 'vi',
    });
    expect(ccSim.ceremonyMode).toBe('cc');
    expect(ccSim.visibleFields).toEqual([]);
    expect(ccSim.gates).toEqual([]);
    expect(ccSim.depositPreview).toBeNull();
    expect(ccSim.readyToComplete).toBe(true);
  });

  it('evaluates conditional visibility, exact Decimal arithmetic, and completion readiness as sample values change', () => {
    const fields = makeContractFields();
    const initial = buildInitialDryRunSamples(fields);

    // Check can_hoa_don -> ma_so_thue becomes visible and required!
    const withInvoice = {
      ...initial,
      [uid(101)]: { valueChecked: true },
    };
    const step1 = simulateDryRunForRole({
      roles: ROLES,
      activeRoleId: uid(10),
      fields,
      documents: DOCS,
      fallbackTitle: 'Hợp đồng dịch vụ',
      routingMode: 'sequential',
      samples: withInvoice,
      previewLanguage: 'en',
    });
    expect(step1.hiddenFields).toHaveLength(0);
    expect(step1.visibleFields.some((f) => f.fieldKey === 'ma_so_thue')).toBe(true);
    // ma_so_thue + giay_phep + chu_ky_b are missing
    expect(step1.missingRequiredCount).toBe(3);
    // English formatting uses comma grouping
    const formulaEn = step1.visibleFields.find((f) => f.fieldKey === 'tong_cong');
    expect(formulaEn?.computedFormulaFormatted).toBe('2,700,000 VND');

    // Fill ma_so_thue, simulated attachment, and simulated signature -> readyToComplete turns true!
    const completedSamples = {
      ...withInvoice,
      [uid(102)]: { valueText: 'MST-DEMO-88' },
      [uid(106)]: { attachmentName: 'gpkd.pdf' },
      [uid(107)]: { signed: true },
    };
    const step2 = simulateDryRunForRole({
      roles: ROLES,
      activeRoleId: uid(10),
      fields,
      documents: DOCS,
      fallbackTitle: 'Hợp đồng dịch vụ',
      routingMode: 'sequential',
      samples: completedSamples,
      previewLanguage: 'en',
    });
    expect(step2.missingRequiredCount).toBe(0);
    expect(step2.filledAttachmentCount).toBe(1);
    expect(step2.readyToComplete).toBe(true);
  });

  it('computes exact Decimal USD/decimal formulas without JS float drift and pricing table VAT + Grand Total', () => {
    const fields: DryRunFieldInput[] = [
      {
        id: uid(201),
        signerId: uid(10),
        fieldKey: 'rate_a',
        fieldType: 'number',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.1,
        label: 'Rate A',
        required: true,
        valueText: '0.1',
      },
      {
        id: uid(202),
        signerId: uid(10),
        fieldKey: 'rate_b',
        fieldType: 'number',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.2,
        label: 'Rate B',
        required: true,
        valueText: '0.2',
      },
      {
        id: uid(203),
        signerId: uid(10),
        fieldKey: 'sum_usd',
        fieldType: 'formula',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.3,
        label: 'Sum USD',
        required: false,
        formula: { expression: 'rate_a + rate_b', decimals: 2, currency: 'USD' },
      },
      {
        id: uid(204),
        signerId: uid(10),
        fieldKey: 'bang_gia',
        fieldType: 'pricing_table',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.45,
        label: 'Bảng giá gói năm',
        required: true,
        options: {
          currency: 'VND',
          vatRate: '10',
          packages: [
            { id: 'basic', name: 'Gói Cơ bản', unitPrice: '3000000', defaultSelected: true },
            { id: 'pro', name: 'Gói Chuyên nghiệp', unitPrice: '6000000' },
          ],
          addons: [
            { id: 'seat', name: 'Tài khoản thêm', unitPrice: '250000', allowQuantity: true, minQty: 0, maxQty: 5, defaultQty: 2 },
          ],
        },
      },
      {
        id: uid(205),
        signerId: uid(10),
        fieldKey: 'sig',
        fieldType: 'signature',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.8,
        label: null,
        required: true,
      },
    ];

    const samples = buildInitialDryRunSamples(fields);
    const sim = simulateDryRunForRole({
      roles: ROLES,
      activeRoleId: uid(10),
      fields,
      documents: DOCS,
      fallbackTitle: 'Báo giá',
      routingMode: 'parallel',
      deposit: {
        amountMode: 'formula',
        amount: null,
        formulaFieldKey: 'bang_gia',
        depositPercent: 50,
      },
      samples,
      previewLanguage: 'vi',
    });

    const usd = sim.visibleFields.find((f) => f.fieldKey === 'sum_usd');
    expect(usd?.computedFormulaRaw).toBe('0.30');
    expect(usd?.computedFormulaFormatted).toBe('$0.30');

    // Pricing table: Basic 3,000,000 + 2 * 250,000 = 3,500,000; + 10% VAT (350,000) = 3,850,000 VND; 50% deposit = 1,925,000 VND
    const pricing = sim.visibleFields.find((f) => f.fieldKey === 'bang_gia');
    expect(pricing?.computedPricing?.subtotal).toBe('3500000');
    expect(pricing?.computedPricing?.vatAmount).toBe('350000');
    expect(pricing?.computedPricing?.grandTotal).toBe('3850000');
    expect(sim.depositPreview?.rawAmount).toBe('1925000');
    expect(sim.depositPreview?.formattedAmount).toBe('1.925.000 VND');
  });

  it('propagates sequential earlier-signer values to downstream signer conditions and formulas', () => {
    const fields: DryRunFieldInput[] = [
      {
        id: uid(301),
        signerId: uid(10), // routingOrder 1
        fieldKey: 'gia_tri_hd',
        fieldType: 'number',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.2,
        label: 'Giá trị đề xuất',
        required: true,
        valueText: '25000000',
      },
      {
        id: uid(302),
        signerId: uid(11), // routingOrder 2 (Approver)
        fieldKey: 'ghi_chu_duyet_lon',
        fieldType: 'text',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.5,
        label: 'Ý kiến phê duyệt vượt hạn mức',
        required: true,
        condition: {
          mode: 'all',
          rules: [{ fieldKey: 'gia_tri_hd', op: 'gt', value: '20000000' }],
        },
      },
    ];

    const samples = buildInitialDryRunSamples(fields);
    const approverHigh = simulateDryRunForRole({
      roles: ROLES,
      activeRoleId: uid(11),
      fields,
      documents: DOCS,
      fallbackTitle: 'Phê duyệt',
      routingMode: 'sequential',
      samples,
      previewLanguage: 'vi',
    });
    expect(approverHigh.visibleFields.map((f) => f.fieldKey)).toEqual(['ghi_chu_duyet_lon']);
    expect(approverHigh.missingRequiredCount).toBe(1);

    // Lower Role 1 sample to 15,000,000 -> Role 2 conditional note hides!
    const approverLow = simulateDryRunForRole({
      roles: ROLES,
      activeRoleId: uid(11),
      fields,
      documents: DOCS,
      fallbackTitle: 'Phê duyệt',
      routingMode: 'sequential',
      samples: { ...samples, [uid(301)]: { valueText: '15000000' } },
      previewLanguage: 'vi',
    });
    expect(approverLow.visibleFields).toHaveLength(0);
    expect(approverLow.hiddenFields.map((f) => f.fieldKey)).toEqual(['ghi_chu_duyet_lon']);
  });
});

describe('Slice 83 deterministic flow check & confidential source guard', () => {
  it('flags zero fields on signer, missing signature, unreachable conditions, missing/hidden formula refs, and blank required labels', () => {
    const roles: DryRunRoleInput[] = [
      {
        id: 'r-main',
        signerRole: 'signer',
        roleLabel: 'Bên A',
        routingOrder: 1,
        deliveryMode: 'email',
        requireEmailOtp: false,
      },
      {
        id: 'r-empty',
        signerRole: 'signer',
        roleLabel: 'Bên B',
        routingOrder: 2,
        deliveryMode: 'link',
        requireEmailOtp: false,
      },
    ];

    const fields: DryRunFieldInput[] = [
      // Blank required label on text input
      {
        id: 'f-blank-label',
        signerId: 'r-main',
        fieldKey: 'so_hop_dong',
        fieldType: 'text',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.1,
        label: '   ',
        required: true,
      },
      // Contradictory numeric interval condition (gt 100 AND lt 50) -> UNREACHABLE_CONDITION
      {
        id: 'f-num',
        signerId: 'r-main',
        fieldKey: 'muc_phi',
        fieldType: 'number',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.2,
        label: 'Mức phí',
        required: false,
      },
      {
        id: 'f-unreachable',
        signerId: 'r-main',
        fieldKey: 'phu_phi',
        fieldType: 'number',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.3,
        label: 'Phụ phí',
        required: false,
        condition: {
          mode: 'all',
          rules: [
            { fieldKey: 'muc_phi', op: 'gt', value: '100' },
            { fieldKey: 'muc_phi', op: 'lt', value: '50' },
          ],
        },
      },
      // Conditional field (valid condition, currently hidden)
      {
        id: 'f-toggle',
        signerId: 'r-main',
        fieldKey: 'co_chiet_khau',
        fieldType: 'checkbox',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.4,
        label: 'Áp dụng chiết khấu',
        required: false,
      },
      {
        id: 'f-hidden-discount',
        signerId: 'r-main',
        fieldKey: 'chiet_khau',
        fieldType: 'number',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.5,
        label: 'Số tiền chiết khấu',
        required: false,
        condition: {
          mode: 'all',
          rules: [{ fieldKey: 'co_chiet_khau', op: 'is_checked' }],
        },
      },
      // Formula referencing both a missing fieldKey and a conditional hidden field
      {
        id: 'f-formula',
        signerId: 'r-main',
        fieldKey: 'thanh_tien',
        fieldType: 'formula',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.6,
        label: 'Thành tiền',
        required: false,
        formula: {
          expression: 'muc_phi - chiet_khau + khong_ton_tai',
          decimals: 0,
          currency: 'VND',
        },
      },
    ];

    const report = runDryRunDeterministicFlowCheck({
      roles,
      fields,
      routingMode: 'sequential',
      deposit: {
        amountMode: 'formula',
        amount: null,
        formulaFieldKey: 'phu_phi',
        depositPercent: 20,
      },
    });

    expect(report.ok).toBe(false);
    const codes = report.findings.map((f) => f.code);
    expect(codes).toContain('SIGNER_ZERO_FIELDS');
    expect(codes).toContain('SIGNER_MISSING_SIGNATURE');
    expect(codes).toContain('MISSING_REQUIRED_LABEL');
    expect(codes).toContain('UNREACHABLE_CONDITION');
    expect(codes).toContain('FORMULA_MISSING_OR_INVALID_REF');
    expect(codes).toContain('FORMULA_HIDDEN_FIELD');
    expect(codes).toContain('DEPOSIT_FORMULA_MISSING_REF');
  });

  it('flags both is_checked and is_unchecked on non-checkbox fields and cross-signer dependency in parallel mode as unreachable (#8629)', () => {
    const roles: DryRunRoleInput[] = [
      { id: 'r1', signerRole: 'signer', roleLabel: 'A', routingOrder: 1, deliveryMode: 'link', requireEmailOtp: false },
      { id: 'r2', signerRole: 'signer', roleLabel: 'B', routingOrder: 2, deliveryMode: 'link', requireEmailOtp: false },
    ];
    const fields: DryRunFieldInput[] = [
      {
        id: 'f1',
        signerId: 'r1',
        fieldKey: 'ho_ten',
        fieldType: 'text',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.1,
        label: 'Họ tên',
        required: true,
      },
      {
        id: 'f-cb',
        signerId: 'r1',
        fieldKey: 'dong_y',
        fieldType: 'checkbox',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.15,
        label: 'Đồng ý điều khoản',
        required: false,
      },
      {
        id: 's1',
        signerId: 'r1',
        fieldType: 'signature',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.8,
        label: null,
        required: true,
      },
      {
        id: 'f2',
        signerId: 'r1',
        fieldKey: 'ghi_chu',
        fieldType: 'text',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.2,
        label: 'Ghi chú',
        required: false,
        condition: { mode: 'all', rules: [{ fieldKey: 'ho_ten', op: 'is_checked' }] },
      },
      {
        id: 'f2-unchecked',
        signerId: 'r1',
        fieldKey: 'ghi_chu_bo_tick',
        fieldType: 'text',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.25,
        label: 'Ghi chú chưa chọn',
        required: false,
        condition: { mode: 'any', rules: [{ fieldKey: 'ho_ten', op: 'is_unchecked' }] },
      },
      {
        id: 'f2-valid-checkbox-unchecked',
        signerId: 'r1',
        fieldKey: 'ly_do_khong_dong_y',
        fieldType: 'text',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.28,
        label: 'Lý do chưa đồng ý',
        required: false,
        condition: { mode: 'all', rules: [{ fieldKey: 'dong_y', op: 'is_unchecked' }] },
      },
      {
        id: 'f3',
        signerId: 'r2',
        fieldKey: 'phan_hoi',
        fieldType: 'text',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.3,
        label: 'Phản hồi',
        required: false,
        condition: { mode: 'all', rules: [{ fieldKey: 'ho_ten', op: 'is_filled' }] },
      },
      {
        id: 's2',
        signerId: 'r2',
        fieldType: 'signature',
        pageNumber: 1,
        xNorm: 0.5,
        yNorm: 0.8,
        label: null,
        required: true,
      },
    ];

    const report = runDryRunDeterministicFlowCheck({
      roles,
      fields,
      routingMode: 'parallel',
    });

    const unreachableIds = report.findings
      .filter((f) => f.code === 'UNREACHABLE_CONDITION')
      .map((f) => f.fieldId);
    expect(unreachableIds).toEqual(['f2', 'f2-unchecked', 'f3']);
  });

  it('passes cleanly when every signer has a signature and conditions/formulas are valid', () => {
    const fields = makeContractFields();
    const samples = {
      ...buildInitialDryRunSamples(fields),
      [uid(101)]: { valueChecked: true },
    };
    const report = runDryRunDeterministicFlowCheck({
      roles: ROLES,
      fields,
      routingMode: 'sequential',
      samples,
    });
    expect(report.ok).toBe(true);
    expect(report.findings).toEqual([]);
  });

  it('strictly marks hr_contract and meeting_minutes as confidential and hides Zalo/VietQR gates', () => {
    expect(isDryRunConfidentialSource('hr_contract')).toBe(true);
    expect(isDryRunConfidentialSource('meeting_minutes')).toBe(true);
    expect(isDryRunConfidentialSource('standalone')).toBe(false);
    expect(isDryRunConfidentialSource('crm_quote')).toBe(false);
    expect(isDryRunConfidentialSource(null)).toBe(false);

    const fields = makeContractFields();
    const sim = simulateDryRunForRole({
      roles: ROLES,
      activeRoleId: uid(10),
      fields,
      documents: DOCS,
      fallbackTitle: 'Hợp đồng lao động',
      routingMode: 'sequential',
      sourceKind: 'hr_contract',
      deposit: {
        amountMode: 'fixed',
        amount: '5000000',
        formulaFieldKey: null,
        depositPercent: null,
      },
      samples: buildInitialDryRunSamples(fields),
      previewLanguage: 'vi',
    });

    expect(sim.depositPreview).toBeNull();
    expect(sim.gates.map((g) => g.kind)).toEqual(['passcode', 'email_otp']);
  });
});

describe('Slice 83 SSR view, viewport, VI/EN preview language & catalog hygiene', () => {
  it('renders Phone 375 px viewport and EN preview copy with zero native title= or raw <select>', () => {
    expect(DRY_RUN_PHONE_WIDTH_PX).toBe(375);
    expect(normalizeDryRunLanguage('en-US')).toBe('en');
    expect(normalizeDryRunLanguage('vi-VN')).toBe('vi');
    expect(formatDryRunVnd('1250000', 'vi')).toBe('1.250.000 VND');
    expect(formatDryRunVnd('1250000', 'en')).toBe('1,250,000 VND');
    expect(formatDryRunFormulaValue('1250.5', { expression: 'x', decimals: 2, currency: 'USD' }, 'en')).toBe(
      '$1,250.50',
    );

    const fields = makeContractFields();
    const html = renderSsr(
      <SignSignerDryRunView
        roles={ROLES}
        activeRoleId={uid(10)}
        onSelectRole={() => undefined}
        viewport="phone"
        onSelectViewport={() => undefined}
        previewLanguage="en"
        onSelectLanguage={() => undefined}
        fields={fields}
        documents={DOCS}
        fallbackTitle="Service Agreement"
        routingMode="sequential"
        sourceKind="hr_contract"
        samples={buildInitialDryRunSamples(fields)}
        onUpdateSample={() => undefined}
        onResetSamples={() => undefined}
        announcement=""
        vyState={{ phase: 'idle' }}
        aiOffOrBudgetStop={false}
        onRunVyCheck={() => undefined}
      />,
      'vi',
    );

    expect(html).toContain('data-viewport="phone"');
    expect(html).toContain('max-w-[375px]');
    expect(html).toContain('lang="en"');
    expect(html).toContain('DRY-RUN SIMULATION - NOT SENT, ZERO DATA SAVED');
    expect(html).toContain('data-testid="sign-dry-run-vy-confidential"');
    // Polite live region mounts empty
    expect(html).toContain('data-testid="sign-dry-run-live"></p>');
    // Zero native title= tooltips
    expect(html).not.toContain(' title="');
  });

  it('keeps vi.ts and en.ts sign.signerDryRun keys identical and free of em/en dashes', () => {
    const viKeys = Object.keys(viCatalog.sign.signerDryRun).sort();
    const enKeys = Object.keys(en.sign.signerDryRun).sort();
    expect(enKeys).toEqual(viKeys);

    for (const [key, val] of Object.entries(viCatalog.sign.signerDryRun)) {
      expect(val, `vi.sign.signerDryRun.${key}`).not.toMatch(DASH_RE);
    }
    for (const [key, val] of Object.entries(en.sign.signerDryRun)) {
      expect(val, `en.sign.signerDryRun.${key}`).not.toMatch(DASH_RE);
    }
  });
});
