// SPDX-License-Identifier: AGPL-3.0-only
// SSR UI, watch-routing, isolation & i18n tests for HR Stage 39B Slice 3 (#10652):
// Non-Trip Staff Daily Expenses & Petty-Cash Reimbursement on `/hr/my` and `/hr/employees`.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HR_STAFF_EXPENSE_CATEGORY_VALUES,
  type HrActionFeedItem,
  type HrSelfStaffExpenseListResult,
  type HrStaffExpenseBriefResult,
  type HrStaffExpenseListResult,
  type HrStaffExpensePolicyListResult,
  type HrStaffExpensePolicyView,
  type HrStaffExpenseView,
  type HrWorkLocationView,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import {
  HR_WATCH_ID_PREFIX,
  hrWatchHref,
  hrWatchStatus,
  hrWatchesToTasks,
  type HrWatchLabels,
} from '../src/lib/vy-hr-watches.ts';

const cache = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['hr', 'finance'] }),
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
        self: {
          staffExpense: {
            ocrAutofill: vi.fn(),
            checkDuplicate: vi.fn(),
            submit: vi.fn(),
            updateDraft: vi.fn(),
            submitDraft: vi.fn(),
            cancel: vi.fn(),
          },
        },
        staffExpense: {
          approve: vi.fn(),
          reject: vi.fn(),
          settlePayroll: vi.fn(),
          settleVoucher: vi.fn(),
          brief: vi.fn(),
          exportXlsx: vi.fn(),
          policy: {
            upsert: vi.fn(),
            archive: vi.fn(),
          },
        },
      },
    },
    queryClient: cache.current,
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
  };
});

const {
  HrSelfStaffExpensesCard,
  countSelfStaffExpenseDuplicateMatches,
  isValidPositiveStaffExpenseMoney,
  normalizeStaffExpenseAmount,
  resolveEffectivePolicyForCategory,
} = await import('../src/components/hr-self-staff-expenses-card.tsx');
const {
  HrStaffExpensesQueue,
  extractStaffExpenseErrorCode,
  staffExpenseErrorKey,
} = await import('../src/components/hr-staff-expenses-queue.tsx');
const {
  readsStaffExpensesSection,
  resolveEmployeesTabParam,
} = await import('../src/routes/hr-employees.tsx');
const { resolveHrMyTabParam } = await import('../src/routes/hr-my.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const EMP_ID = '00000000-0000-7000-8000-000000003901';
const LE_ID = '00000000-0000-7000-8000-000000003902';
const BRANCH_A_ID = '00000000-0000-7000-8000-000000003903';
const BRANCH_B_ID = '00000000-0000-7000-8000-000000003904';
const PROPOSAL_ID = '00000000-0000-7000-8000-000000003999';
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

function makeClaim(over: Partial<HrStaffExpenseView> & { id: string }): HrStaffExpenseView {
  return {
    legalEntityId: LE_ID,
    employeeId: EMP_ID,
    employeeName: 'Trần Minh Khôi',
    departmentId: null,
    departmentName: null,
    workLocationId: null,
    workLocationName: null,
    category: 'transport_grab',
    expenseOn: '2026-12-10',
    amount: '250000',
    vendorName: 'Grab Vietnam',
    invoiceNumber: 'GRAB-1001',
    hasVatInvoice: false,
    description: 'Di chuyển gặp khách hàng quận 1',
    receipt: {
      filename: 'grab-1001.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 4096,
      sha256: SHA_A,
    },
    ocrSuggested: false,
    status: 'submitted',
    settlementMode: null,
    settlementMonth: null,
    payrollRunId: null,
    financeProposalId: null,
    settledAt: null,
    reviewedBy: null,
    reviewedAt: null,
    decisionNote: null,
    createdAt: '2026-12-10T09:00:00.000Z',
    updatedAt: '2026-12-10T09:00:00.000Z',
    canEditDraft: false,
    canSubmitDraft: false,
    canCancel: true,
    canApprove: true,
    canReject: true,
    exceedsBranchCap: false,
    branchCapVnd: '2000000',
    missingVatInvoiceWarning: false,
    duplicateWarning: false,
    duplicateMatchCount: 0,
    duplicateReasons: [],
    ...over,
  };
}

function makePolicy(over: Partial<HrStaffExpensePolicyView> = {}): HrStaffExpensePolicyView {
  return {
    id: null,
    legalEntityId: LE_ID,
    workLocationId: null,
    workLocationName: null,
    category: 'transport_grab',
    monthlySoftCapVnd: '5000000',
    branchManagerMaxApproveVnd: '2000000',
    vatInvoiceThresholdVnd: '200000',
    requireReceipt: false,
    active: true,
    isDefault: false,
    createdAt: null,
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...over,
  };
}

function makeBranch(id: string, name: string, code: string): HrWorkLocationView {
  return {
    id,
    legalEntityId: LE_ID,
    code,
    name,
    address: '123 Nguyễn Huệ, Q1',
    managerUserId: null,
    managerName: null,
    archivedAt: null,
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
  };
}

function wrap(ui: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );
}

function collectStrings(obj: unknown, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof obj === 'string') {
    out[prefix] = obj;
    return out;
  }
  if (obj && typeof obj === 'object') {
    for (const [key, val] of Object.entries(obj as Record<string, unknown>)) {
      Object.assign(out, collectStrings(val, prefix ? `${prefix}.${key}` : key));
    }
  }
  return out;
}

function placeholdersOf(text: string): string[] {
  const matches = text.match(/\{[a-zA-Z0-9_]+(?:,\s*[a-zA-Z]+)?\}/g) ?? [];
  return [...new Set(matches)].sort();
}

const WATCH_LABELS: HrWatchLabels = {
  ownerName: 'Ly',
  title: (id) => `title:${id}`,
  count: (count) => `${count} items`,
  due: (date) => `Due ${date}`,
  noDue: 'No due date',
  sourceType: 'HR',
  openStep: 'Open the HR screen',
};

describe('HR Stage 39B Slice 3 Web UI & Watch Routing (#10652)', () => {
  beforeEach(() => {
    cache.current.clear();
  });

  it('validates locale-strict decimal money strings and computes pre-submit duplicate counts cleanly', () => {
    // Vietnamese locale: '.' for thousands grouping, ',' for decimals
    expect(normalizeStaffExpenseAmount('1.250.000', 'vi')).toBe('1250000');
    expect(normalizeStaffExpenseAmount('150.000', 'vi')).toBe('150000');
    expect(normalizeStaffExpenseAmount('1.250.000,50', 'vi')).toBe('1250000.50');
    expect(normalizeStaffExpenseAmount('1250,50', 'vi')).toBe('1250.50');
    expect(isValidPositiveStaffExpenseMoney('250000', 'vi')).toBe(true);
    expect(isValidPositiveStaffExpenseMoney('150.000', 'vi')).toBe(true);
    // Reject ambiguous English-formatted decimals in VI locale (prevents 1000x discrepancy)
    expect(isValidPositiveStaffExpenseMoney('1.50', 'vi')).toBe(false);
    expect(isValidPositiveStaffExpenseMoney('1,250,000', 'vi')).toBe(false);

    // English locale: ',' for thousands grouping, '.' for decimals
    expect(normalizeStaffExpenseAmount('1,250,000', 'en')).toBe('1250000');
    expect(normalizeStaffExpenseAmount(' 450 000.50 ', 'en')).toBe('450000.50');
    expect(normalizeStaffExpenseAmount('1,250,000.50', 'en')).toBe('1250000.50');
    expect(isValidPositiveStaffExpenseMoney('1,250,000', 'en')).toBe(true);
    // Reject ambiguous Vietnamese-formatted decimals in EN locale
    expect(isValidPositiveStaffExpenseMoney('1,50', 'en')).toBe(false);
    expect(isValidPositiveStaffExpenseMoney('1.250.000', 'en')).toBe(false);

    // Reject zero, negative, and malformed values in both locales
    expect(isValidPositiveStaffExpenseMoney('0', 'vi')).toBe(false);
    expect(isValidPositiveStaffExpenseMoney('-1000', 'vi')).toBe(false);
    expect(isValidPositiveStaffExpenseMoney('100abc', 'en')).toBe(false);
    expect(isValidPositiveStaffExpenseMoney('1..200', 'vi')).toBe(false);
    expect(isValidPositiveStaffExpenseMoney('abc', 'vi')).toBe(false);

    const existing: HrStaffExpenseView[] = [
      makeClaim({ id: '00000000-0000-7000-8000-000000000011', status: 'submitted' }),
      makeClaim({
        id: '00000000-0000-7000-8000-000000000012',
        status: 'rejected',
        invoiceNumber: 'INV-REJ',
        vendorName: 'Rejected Shop',
        receipt: { filename: 'r.pdf', mimeType: 'application/pdf', sizeBytes: 1024, sha256: SHA_B },
      }),
      makeClaim({
        id: '00000000-0000-7000-8000-000000000013',
        status: 'cancelled',
        invoiceNumber: 'INV-CAN',
        vendorName: 'Cancelled Shop',
        receipt: null,
      }),
    ];

    // Invoice tuple match (case-insensitive + decimal-equal)
    expect(
      countSelfStaffExpenseDuplicateMatches(
        {
          invoiceNumber: ' grab-1001 ',
          vendorName: '',
          amount: '250000.00',
          expenseOn: '2026-12-10',
          receiptSha256: null,
        },
        existing,
        'en',
      ),
    ).toBe(1);

    // Vendor tuple match when invoice is blank
    expect(
      countSelfStaffExpenseDuplicateMatches(
        {
          invoiceNumber: '',
          vendorName: 'grab vietnam',
          amount: '250000',
          expenseOn: '2026-12-10',
          receiptSha256: null,
        },
        existing,
      ),
    ).toBe(1);

    // Editing an existing draft excludes itself
    expect(
      countSelfStaffExpenseDuplicateMatches(
        {
          invoiceNumber: 'GRAB-1001',
          vendorName: 'Grab Vietnam',
          amount: '250000',
          expenseOn: '2026-12-10',
          receiptSha256: SHA_A,
          excludeClaimId: '00000000-0000-7000-8000-000000000011',
        },
        existing,
      ),
    ).toBe(0);

    // Rejected and cancelled claims are never counted as duplicates
    expect(
      countSelfStaffExpenseDuplicateMatches(
        {
          invoiceNumber: 'INV-REJ',
          vendorName: 'Cancelled Shop',
          amount: '250000',
          expenseOn: '2026-12-10',
          receiptSha256: SHA_B,
        },
        existing,
      ),
    ).toBe(0);

    // Policy resolution prefers branch-specific override over company default
    const orgPol = makePolicy({ workLocationId: null, vatInvoiceThresholdVnd: '200000' });
    const branchPol = makePolicy({ workLocationId: BRANCH_A_ID, vatInvoiceThresholdVnd: '500000' });
    expect(resolveEffectivePolicyForCategory([orgPol, branchPol], 'transport_grab', BRANCH_A_ID).vatInvoiceThresholdVnd).toBe(
      '500000',
    );
    expect(resolveEffectivePolicyForCategory([orgPol, branchPol], 'transport_grab', BRANCH_B_ID).vatInvoiceThresholdVnd).toBe(
      '200000',
    );

    // Known error code extraction and key mapping
    expect(extractStaffExpenseErrorCode({ data: { code: 'HR_STAFF_EXPENSE_ALREADY_SETTLED' } })).toBe(
      'HR_STAFF_EXPENSE_ALREADY_SETTLED',
    );
    expect(staffExpenseErrorKey('HR_STAFF_EXPENSE_ALREADY_SETTLED')).toBe('alreadySettled');
    expect(staffExpenseErrorKey('HR_STAFF_EXPENSE_FINANCE_UNAVAILABLE')).toBe('financeUnavailable');
    expect(staffExpenseErrorKey('HR_STAFF_EXPENSE_PAYROLL_NOT_SYNCED')).toBe('payrollNotSynced');
    expect(staffExpenseErrorKey('HR_STAFF_EXPENSE_EXCEEDS_BRANCH_CAP')).toBe('exceedsBranchCap');
    expect(staffExpenseErrorKey('HR_STAFF_EXPENSE_BRANCH_FORBIDDEN')).toBe('branchForbidden');
    expect(staffExpenseErrorKey('HR_STAFF_EXPENSE_RECEIPT_REQUIRED')).toBe('receiptRequired');
    expect(staffExpenseErrorKey('UNKNOWN_CODE')).toBeNull();
  });

  it('renders HrSelfStaffExpensesCard in VI & EN, auto-hiding branch selector when workLocations is empty', () => {
    const draftClaim = makeClaim({
      id: '00000000-0000-7000-8000-000000000021',
      status: 'draft',
      canEditDraft: true,
      canSubmitDraft: true,
      canCancel: true,
      missingVatInvoiceWarning: true,
      duplicateWarning: true,
      duplicateMatchCount: 1,
      duplicateReasons: ['invoice_tuple'],
    });
    const settledPayrollClaim = makeClaim({
      id: '00000000-0000-7000-8000-000000000022',
      category: 'delivery_courier',
      status: 'approved',
      hasVatInvoice: true,
      settlementMode: 'payroll_reimbursement',
      settlementMonth: '2026-12',
      settledAt: '2026-12-12T10:00:00.000Z',
      canCancel: false,
    });
    const settledVoucherClaim = makeClaim({
      id: '00000000-0000-7000-8000-000000000023',
      category: 'branch_petty_cash',
      status: 'approved',
      settlementMode: 'finance_voucher',
      financeProposalId: PROPOSAL_ID,
      settledAt: '2026-12-12T11:00:00.000Z',
      canCancel: false,
    });

    const singleLocationData: HrSelfStaffExpenseListResult = {
      employeeId: EMP_ID,
      employeeName: 'Trần Minh Khôi',
      homeLocationId: null,
      workLocations: [],
      policies: [makePolicy()],
      items: [draftClaim, settledPayrollClaim, settledVoucherClaim],
      totals: {
        draftTotal: '250000',
        submittedTotal: '0',
        approvedTotal: '500000',
        rejectedTotal: '0',
      },
    };

    for (const locale of ['vi', 'en'] as const) {
      const html = wrap(<HrSelfStaffExpensesCard dataOverride={singleLocationData} />, locale);
      expect(html).toContain('hr-self-staff-expenses-card');
      // All 6 VN SME categories must be present in the category dropdown
      for (const cat of HR_STAFF_EXPENSE_CATEGORY_VALUES) {
        expect(html).toContain(`value="${cat}"`);
      }
      // Single-location OPC/SME: branch selector MUST be completely absent
      expect(html).not.toContain('hr-self-staff-expense-branch-field');
      expect(html).not.toContain('hr-self-staff-expense-branch');
      // VAT checkbox, draft edit/submit/cancel controls, duplicate & missing-VAT & settlement badges
      expect(html).toContain('hr-self-staff-expense-vat');
      expect(html).toContain('hr-self-staff-expense-edit-draft');
      expect(html).toContain('hr-self-staff-expense-submit-draft');
      expect(html).toContain('hr-self-staff-expense-cancel');
      expect(html).toContain('hr-self-staff-expense-missing-vat-badge');
      expect(html).toContain('hr-self-staff-expense-duplicate-badge');
      expect(html).toContain('hr-self-staff-expense-settlement-payroll');
      expect(html).toContain('hr-self-staff-expense-settlement-voucher');
      // Mobile >=44px touch targets
      expect(html).toContain('min-h-11');
      // Zero #1210 violations
      expect(html).not.toMatch(/Hỏi Ly|Ask Ly/i);
    }

    // Multi-branch SME: branch selector appears
    const multiBranchData: HrSelfStaffExpenseListResult = {
      ...singleLocationData,
      homeLocationId: BRANCH_A_ID,
      workLocations: [
        { id: BRANCH_A_ID, name: 'Chi nhánh Q1', code: 'Q1' },
        { id: BRANCH_B_ID, name: 'Chi nhánh Thủ Đức', code: 'TD' },
      ],
    };
    const branchHtml = wrap(<HrSelfStaffExpensesCard dataOverride={multiBranchData} />, 'vi');
    expect(branchHtml).toContain('hr-self-staff-expense-branch-field');
    expect(branchHtml).toContain('hr-self-staff-expense-branch');
    expect(branchHtml).toContain('Chi nhánh Q1');
    expect(branchHtml).toContain('Chi nhánh Thủ Đức');
  });

  it('enforces strict branch-manager isolation on HrStaffExpensesQueue (escalation above cap, zero policy/settlement/XLSX/salary UI)', () => {
    const withinCap = makeClaim({
      id: '00000000-0000-7000-8000-000000000031',
      workLocationId: BRANCH_A_ID,
      workLocationName: 'Chi nhánh Q1',
      amount: '500000',
      status: 'submitted',
      canApprove: true,
      canReject: true,
      exceedsBranchCap: false,
    });
    const overCap = makeClaim({
      id: '00000000-0000-7000-8000-000000000032',
      workLocationId: BRANCH_A_ID,
      workLocationName: 'Chi nhánh Q1',
      amount: '3500000',
      status: 'submitted',
      canApprove: false,
      canReject: true,
      exceedsBranchCap: true,
      branchCapVnd: '2000000',
    });
    const alreadyApproved = makeClaim({
      id: '00000000-0000-7000-8000-000000000033',
      workLocationId: BRANCH_A_ID,
      workLocationName: 'Chi nhánh Q1',
      amount: '400000',
      status: 'approved',
      canApprove: false,
      canReject: false,
    });

    const branchList: HrStaffExpenseListResult = {
      scope: 'branch',
      managedLocationIds: [BRANCH_A_ID],
      canManagePolicies: false,
      items: [withinCap, overCap, alreadyApproved],
      totals: {
        draftTotal: '0',
        submittedTotal: '4000000',
        approvedTotal: '400000',
        rejectedTotal: '0',
      },
    };

    for (const locale of ['vi', 'en'] as const) {
      const html = wrap(
        <HrStaffExpensesQueue mode="branch_self" listOverride={branchList} />,
        locale,
      );
      expect(html).toContain('hr-branch-staff-expenses-queue');
      expect(html).toContain('hr-staff-expense-approve');
      expect(html).toContain('hr-staff-expense-escalation-notice');
      // Branch manager MUST NEVER see policy drawer, XLSX export, or settlement/payroll buttons
      expect(html).not.toContain('hr-staff-expense-policy-toggle');
      expect(html).not.toContain('hr-staff-expense-policy-drawer');
      expect(html).not.toContain('hr-staff-expense-export-xlsx');
      expect(html).not.toContain('hr-staff-expense-settlement-controls');
      expect(html).not.toContain('hr-staff-expense-settle-payroll');
      expect(html).not.toContain('hr-staff-expense-settle-voucher');
    }

    // Even if server returned org scope inside branch_self mode, branch_self MUST hard-deny owner controls
    const orgLeakAttempt: HrStaffExpenseListResult = {
      ...branchList,
      scope: 'org',
      canManagePolicies: true,
    };
    const safeBranchHtml = wrap(
      <HrStaffExpensesQueue mode="branch_self" listOverride={orgLeakAttempt} />,
      'vi',
    );
    expect(safeBranchHtml).not.toContain('hr-staff-expense-policy-toggle');
    expect(safeBranchHtml).not.toContain('hr-staff-expense-export-xlsx');
    expect(safeBranchHtml).not.toContain('hr-staff-expense-settlement-controls');

    // Fail-closed in branch_self mode when caller is a regular employee (no branch queue data)
    const regularHtml = wrap(<HrStaffExpensesQueue mode="branch_self" />, 'vi');
    expect(regularHtml).toBe('');
  });

  it('renders owner/admin queue with Ly badges, deterministic brief, policy drawer, single-shot settlement & locked-month guards', () => {
    const submittedWithBadges = makeClaim({
      id: '00000000-0000-7000-8000-000000000041',
      status: 'submitted',
      ocrSuggested: true,
      missingVatInvoiceWarning: true,
      duplicateWarning: true,
      duplicateMatchCount: 2,
      duplicateReasons: ['invoice_tuple', 'receipt_sha256'],
      canApprove: true,
      canReject: true,
    });
    const approvedUnsettled = makeClaim({
      id: '00000000-0000-7000-8000-000000000042',
      status: 'approved',
      expenseOn: '2026-12-12',
      canApprove: false,
      canReject: false,
    });
    const approvedSettledPayroll = makeClaim({
      id: '00000000-0000-7000-8000-000000000043',
      status: 'approved',
      settlementMode: 'payroll_reimbursement',
      settlementMonth: '2026-11',
      settledAt: '2026-12-12T10:00:00.000Z',
      canApprove: false,
      canReject: false,
    });
    const approvedSettledVoucher = makeClaim({
      id: '00000000-0000-7000-8000-000000000044',
      status: 'approved',
      settlementMode: 'finance_voucher',
      financeProposalId: PROPOSAL_ID,
      settledAt: '2026-12-12T11:00:00.000Z',
      canApprove: false,
      canReject: false,
    });

    const orgList: HrStaffExpenseListResult = {
      scope: 'org',
      managedLocationIds: [],
      canManagePolicies: true,
      items: [submittedWithBadges, approvedUnsettled, approvedSettledPayroll, approvedSettledVoucher],
      totals: {
        draftTotal: '0',
        submittedTotal: '250000',
        approvedTotal: '750000',
        rejectedTotal: '0',
      },
    };

    const policies: HrStaffExpensePolicyListResult = {
      legalEntityId: LE_ID,
      usingDefaults: false,
      items: [makePolicy()],
    };

    const deterministicBrief: HrStaffExpenseBriefResult = {
      legalEntityId: LE_ID,
      month: '2026-12',
      scope: 'org',
      summary: 'Tổng hợp xác định 4 khoản chi trong tháng 2026-12.',
      highlights: ['1 danh mục chạm hạn mức tháng.'],
      checks: [
        {
          code: 'duplicate_receipt',
          severity: 'warn',
          count: 1,
          llmCost: 0,
          summaryVi: '1 khoản nghi trùng chứng từ.',
          summaryEn: '1 possible duplicate receipt.',
        },
        {
          code: 'monthly_soft_cap_alert',
          severity: 'warn',
          count: 1,
          llmCost: 0,
          summaryVi: '1 danh mục vượt hạn mức tháng.',
          summaryEn: '1 category exceeded monthly soft cap.',
        },
        {
          code: 'missing_vat_invoice',
          severity: 'warn',
          count: 1,
          llmCost: 0,
          summaryVi: '1 khoản thiếu hóa đơn VAT.',
          summaryEn: '1 claim missing VAT invoice.',
        },
      ],
      nextActions: ['Kiểm tra khoản nghi trùng trước khi duyệt.'],
      tainted: true,
      humanApprovalRequired: true,
      ai: { ok: false, reason: 'off' },
    };

    const lockedMonths = new Set<string>([`${LE_ID}:2026-12`]);

    // Single-location owner/admin: policy drawer hides branch selector
    const html = wrap(
      <HrStaffExpensesQueue
        legalEntityId={LE_ID}
        orgSlug="acme"
        initialPolicyDrawerOpen={true}
        listOverride={orgList}
        policiesOverride={policies}
        workLocationsOverride={[]}
        briefOverride={deterministicBrief}
        lockedRunMonthsOverride={lockedMonths}
      />,
      'vi',
    );

    expect(html).toContain('hr-staff-expenses-queue');
    // Ly deterministic inline badges & brief panel (tainted + AI-off fallback)
    expect(html).toContain('hr-staff-expense-strip-duplicate');
    expect(html).toContain('hr-staff-expense-strip-missing-vat');
    expect(html).toContain('hr-staff-expense-soft-cap-badge');
    expect(html).toContain('hr-staff-expense-check-duplicate_receipt');
    expect(html).toContain('hr-staff-expense-check-missing_vat_invoice');
    expect(html).toContain('hr-staff-expense-check-monthly_soft_cap_alert');
    expect(html).toContain('hr-staff-expense-ly-brief-btn');
    expect(html).toContain('hr-staff-expense-ly-brief');
    expect(html).toContain('Quy tắc xác định (AI tắt)');
    // Zero #1210 Ask-Ly chat triggers
    expect(html).not.toMatch(/Hỏi Ly|Ask Ly/i);

    // Owner/admin policy drawer & XLSX export; branch selector hidden when 0 workLocations
    expect(html).toContain('hr-staff-expense-policy-drawer');
    expect(html).toContain('hr-staff-expense-export-xlsx');
    expect(html).not.toContain('hr-staff-expense-policy-branch-wrap');
    expect(html).not.toContain('hr-staff-expense-branch-filter');

    // Unsettled approved claim has both settlement paths + locked-month warning for 2026-12
    expect(html).toContain('hr-staff-expense-settlement-controls');
    expect(html).toContain('Gộp vào bảng lương nháp');
    expect(html).toContain('Tạo đề xuất Phiếu chi / Ủy nhiệm chi');
    expect(html).toContain('Bảng lương tháng 2026-12 đã chốt');

    // Already-settled claims show locked banner + disabled buttons + Finance proposal deep link
    expect(html).toContain('hr-staff-expense-settled-summary');
    expect(html).toContain('hr-staff-expense-finance-proposal-link');
    expect(html).toContain(`/acme/inbox/${PROPOSAL_ID}`);

    // Multi-branch owner/admin: branch filter & policy branch selector appear
    const multiBranchHtml = wrap(
      <HrStaffExpensesQueue
        legalEntityId={LE_ID}
        initialPolicyDrawerOpen={true}
        listOverride={orgList}
        policiesOverride={policies}
        workLocationsOverride={[makeBranch(BRANCH_A_ID, 'Chi nhánh Q1', 'Q1')]}
      />,
      'en',
    );
    expect(multiBranchHtml).toContain('hr-staff-expense-branch-filter');
    expect(multiBranchHtml).toContain('hr-staff-expense-policy-branch');
    expect(multiBranchHtml).toContain('Chi nhánh Q1');
  });

  it('routes VyTasksRail staff-expense watches accurately for owner/admin and branch managers', () => {
    const ownerPending: HrActionFeedItem = {
      id: 'staff-expense-pending',
      category: 'staff_expense_pending',
      bucket: 'attention',
      count: 3,
      dueDate: null,
      daysRemaining: null,
      href: '/hr/employees',
      tabHint: 'staff_expenses',
      severity: 'warn',
    };
    const branchPending: HrActionFeedItem = {
      ...ownerPending,
      href: '/hr/my',
    };
    const capWarn: HrActionFeedItem = {
      id: 'petty-cash-cap-warning',
      category: 'petty_cash_cap_warning',
      bucket: 'attention',
      count: 1,
      dueDate: null,
      daysRemaining: null,
      href: '/hr/employees',
      tabHint: 'staff_expenses',
      severity: 'warn',
    };
    const capCritical: HrActionFeedItem = {
      ...capWarn,
      severity: 'critical',
    };

    expect(hrWatchStatus(ownerPending)).toBe('needsInput');
    expect(hrWatchStatus(capWarn)).toBe('tracking');
    expect(hrWatchStatus(capCritical)).toBe('needsInput');

    expect(hrWatchHref(ownerPending)).toBe('/hr/employees?tab=approvals&section=staff_expenses');
    expect(hrWatchHref(branchPending)).toBe('/hr/my?tab=staff_expenses');
    expect(hrWatchHref({ href: '//evil.example/hr', tabHint: 'staff_expenses' })).toBeNull();

    const tasks = hrWatchesToTasks([ownerPending, branchPending, capCritical], WATCH_LABELS);
    expect(tasks).toHaveLength(3);
    expect(tasks[0]).toMatchObject({
      id: `${HR_WATCH_ID_PREFIX}staff-expense-pending`,
      status: 'needsInput',
      href: '/hr/employees?tab=approvals&section=staff_expenses',
      owner: 'Ly',
    });
    expect(tasks[1]).toMatchObject({
      status: 'needsInput',
      href: '/hr/my?tab=staff_expenses',
    });
    expect(tasks[2]).toMatchObject({
      id: `${HR_WATCH_ID_PREFIX}petty-cash-cap-warning`,
      status: 'needsInput',
      href: '/hr/employees?tab=approvals&section=staff_expenses',
    });

    // Route tab resolvers handle both direct and deep-linked query strings
    expect(resolveEmployeesTabParam('?tab=approvals&section=staff_expenses')).toBe('approvals');
    expect(resolveEmployeesTabParam('?tab=staff_expenses')).toBe('approvals');
    expect(resolveEmployeesTabParam('?tab=directory')).toBe('directory');
    expect(resolveEmployeesTabParam('')).toBe('directory');
    expect(readsStaffExpensesSection('?tab=approvals&section=staff_expenses')).toBe(true);
    expect(readsStaffExpensesSection('?tab=staff_expenses')).toBe(true);
    expect(readsStaffExpensesSection('?tab=approvals')).toBe(false);
    expect(resolveHrMyTabParam('?tab=staff_expenses')).toBe('pay');
    expect(resolveHrMyTabParam('?tab=attendance')).toBe('attendance');
    expect(resolveHrMyTabParam('')).toBe('overview');
  });

  it('maintains strict VI/EN i18n key & placeholder parity, zero em/en dashes, and #1210 coworker rules', () => {
    const pairs = [
      ['hrMy.stage39b', viMessages.hrMy.stage39b, enMessages.hrMy.stage39b],
      ['hrEmployees.stage39bExpenses', viMessages.hrEmployees.stage39bExpenses, enMessages.hrEmployees.stage39bExpenses],
    ] as const;

    for (const [ns, viObj, enObj] of pairs) {
      const viFlat = collectStrings(viObj);
      const enFlat = collectStrings(enObj);
      expect(Object.keys(viFlat).sort(), `${ns} keys`).toEqual(Object.keys(enFlat).sort());
      for (const key of Object.keys(viFlat)) {
        const viVal = viFlat[key] ?? '';
        const enVal = enFlat[key] ?? '';
        expect(placeholdersOf(viVal), `${ns}.${key} placeholders`).toEqual(placeholdersOf(enVal));
        expect(viVal, `${ns}.${key} vi dashes`).not.toMatch(/[–—]/);
        expect(enVal, `${ns}.${key} en dashes`).not.toMatch(/[–—]/);
        // Must use {finance} placeholder rather than hardcoded Ly or Vy
        expect(viVal, `${ns}.${key} vi hardcoded coworker`).not.toMatch(/\b(Ly|Vy)\b/);
        expect(enVal, `${ns}.${key} en hardcoded coworker`).not.toMatch(/\b(Ly|Vy)\b/);
        // #1210 compliance: never frame operational coworker as assistant or chatbot
        expect(viVal, `${ns}.${key} vi #1210`).not.toMatch(/Hỏi \{finance\}|trợ lý/i);
        expect(enVal, `${ns}.${key} en #1210`).not.toMatch(/Ask \{finance\}|assistant/i);
      }
    }
  });
});
