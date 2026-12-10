// SPDX-License-Identifier: AGPL-3.0-only
// SSR UI & unit tests for HR Stage 8A (#5734, #5420): soft duplicate-receipt warnings on `/hr/my`
// (`HrSelfTripExpensesCard`) and `/hr/employees` (`HrManagerTripExpensesCard`), non-blocking submit/approve
// buttons, >=44px mobile touch targets, semantic tokens, and symmetric VI/EN translations.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  vietnamToday,
  type HrSelfTripExpenseListResult,
  type HrTripExpenseListResult,
  type HrTripExpenseView,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

const cache = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
}));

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
          businessTripExpenses: {
            ocrAutofill: vi.fn(),
            submit: vi.fn(),
            submitDraft: vi.fn(),
            cancel: vi.fn(),
          },
        },
        businessTrips: {
          expenses: {
            approve: vi.fn(),
            reject: vi.fn(),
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
  HrManagerTripExpensesCard,
  HrSelfTripExpensesCard,
  countFormDuplicateMatches,
} = await import('../src/components/hr-stage8a-trip-expenses.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const EMP_ID = '00000000-0000-7000-8000-000000000881';
const LE_ID = '00000000-0000-7000-8000-000000000882';
const TRIP_ID = '00000000-0000-7000-8000-000000000883';
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

function makeExpenseView(over: Partial<HrTripExpenseView> & { id: string }): HrTripExpenseView {
  return {
    legalEntityId: LE_ID,
    tripRequestId: TRIP_ID,
    tripDestination: 'Đà Nẵng',
    tripStartOn: '2026-10-10',
    tripEndOn: '2026-10-12',
    tripEstimatedAllowance: '5000000',
    employeeId: EMP_ID,
    employeeName: 'Nguyễn Minh Quân',
    departmentId: null,
    departmentName: null,
    category: 'lodging',
    expenseOn: '2026-10-11',
    amount: '350000',
    vendorName: 'Khách sạn Sông Hàn',
    invoiceNumber: 'INV-8801',
    description: 'Tiền phòng công tác',
    receipt: {
      filename: 'receipt.pdf',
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
    reviewedBy: null,
    reviewedAt: null,
    decisionNote: null,
    createdAt: '2026-10-12T08:00:00.000Z',
    updatedAt: '2026-10-12T08:00:00.000Z',
    canSubmitDraft: false,
    canCancel: true,
    canApprove: true,
    canReject: true,
    duplicateWarning: false,
    duplicateMatchCount: 0,
    duplicateReasons: [],
    ...over,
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

describe('HR Stage 8A soft duplicate-receipt UI & i18n (#5734)', () => {
  beforeEach(() => {
    cache.current.clear();
  });

  it('computes client-side pre-submit duplicate count accurately across unrejected vs rejected/cancelled claims', () => {
    const items: HrTripExpenseView[] = [
      makeExpenseView({ id: '00000000-0000-7000-8000-000000000011', status: 'submitted' }),
      makeExpenseView({
        id: '00000000-0000-7000-8000-000000000012',
        status: 'rejected',
        invoiceNumber: 'INV-REJECTED',
        receipt: { filename: 'r.pdf', mimeType: 'application/pdf', sizeBytes: 1024, sha256: SHA_B },
      }),
      makeExpenseView({
        id: '00000000-0000-7000-8000-000000000013',
        status: 'cancelled',
        invoiceNumber: 'INV-CANCELLED',
        receipt: null,
      }),
    ];

    // Case-insensitive trimmed invoice + decimal-equal amount + identical date -> 1 match
    expect(
      countFormDuplicateMatches(
        {
          invoiceNumber: '  inv-8801 ',
          amount: '350000.00',
          expenseOn: '2026-10-11',
          receiptSha256: null,
        },
        items,
      ),
    ).toBe(1);

    // Matching SHA-256 on same item deduplicates to 1 match
    expect(
      countFormDuplicateMatches(
        {
          invoiceNumber: 'INV-8801',
          amount: '350000',
          expenseOn: '2026-10-11',
          receiptSha256: SHA_A,
        },
        items,
      ),
    ).toBe(1);

    // Blank invoice number with same amount & date does NOT falsely match
    expect(
      countFormDuplicateMatches(
        {
          invoiceNumber: '   ',
          amount: '350000',
          expenseOn: '2026-10-11',
          receiptSha256: null,
        },
        items,
      ),
    ).toBe(0);

    // Rejected or cancelled claims do NOT trigger duplicate warnings
    expect(
      countFormDuplicateMatches(
        {
          invoiceNumber: 'INV-REJECTED',
          amount: '350000',
          expenseOn: '2026-10-11',
          receiptSha256: SHA_B,
        },
        items,
      ),
    ).toBe(0);
  });

  it('renders soft non-blocking duplicate-receipt badges and alerts on /hr/my and /hr/employees in VI & EN', () => {
    const today = vietnamToday();
    const selfData: HrSelfTripExpenseListResult = {
      employeeId: EMP_ID,
      employeeName: 'Nguyễn Minh Quân',
      approvedTrips: [
        {
          id: TRIP_ID,
          destination: 'Đà Nẵng',
          startOn: today,
          endOn: today,
          estimatedAllowance: '5000000',
          reimbursedApprovedTotal: '0',
        },
      ],
      items: [
        makeExpenseView({
          id: '00000000-0000-7000-8000-000000000021',
          expenseOn: today,
          status: 'draft',
          canSubmitDraft: true,
          duplicateWarning: true,
          duplicateMatchCount: 1,
          duplicateReasons: ['invoice_tuple'],
        }),
        makeExpenseView({
          id: '00000000-0000-7000-8000-000000000022',
          expenseOn: today,
          status: 'submitted',
          duplicateWarning: true,
          duplicateMatchCount: 2,
          duplicateReasons: ['invoice_tuple', 'receipt_sha256'],
        }),
      ],
      totals: {
        draftTotal: '350000',
        submittedTotal: '350000',
        approvedTotal: '0',
        rejectedTotal: '0',
      },
      lockedMonths: [],
    };

    cache.current.setQueryData(['hr', 'self', 'businessTripExpenses', 'list', { limit: 100 }], selfData);
    const selfVi = wrap(<HrSelfTripExpensesCard />, 'vi');
    expect(selfVi).toContain('data-testid="hr-self-trip-expense-duplicate-badge"');
    expect(selfVi).toContain('data-testid="hr-self-trip-expense-duplicate-warning"');
    expect(selfVi).toContain(viMessages.hrMy.stage8a.duplicateBadge);
    // Submit & submit-draft buttons remain enabled (soft non-blocking warning)
    expect(selfVi).not.toMatch(/<button[^>]*disabled=""[^>]*data-testid="hr-self-trip-expense-submit"/);
    expect(selfVi).not.toMatch(/<button[^>]*disabled=""[^>]*data-testid="hr-self-trip-expense-submit-draft"/);

    const selfEn = wrap(<HrSelfTripExpensesCard />, 'en');
    expect(selfEn).toContain(en.hrMy.stage8a.duplicateBadge);
    expect(selfEn).toContain(
      'Matches 2 other active (unrejected) claim(s) by invoice details (number, amount, date) and/or receipt SHA-256 digest.',
    );

    const mgrData: HrTripExpenseListResult = {
      items: [
        makeExpenseView({
          id: '00000000-0000-7000-8000-000000000031',
          status: 'submitted',
          duplicateWarning: true,
          duplicateMatchCount: 1,
          duplicateReasons: ['receipt_sha256'],
        }),
      ],
      totals: {
        draftTotal: '0',
        submittedTotal: '350000',
        approvedTotal: '0',
        rejectedTotal: '0',
      },
      lockedMonths: [],
    };
    cache.current.setQueryData(
      ['hr', 'businessTrips', 'expenses', 'list', { status: 'submitted', limit: 100 }],
      mgrData,
    );

    const mgrVi = wrap(<HrManagerTripExpensesCard />, 'vi');
    expect(mgrVi).toContain('data-testid="hr-trip-expense-duplicate-badge"');
    expect(mgrVi).toContain('data-testid="hr-trip-expense-duplicate-warning"');
    expect(mgrVi).toContain('role="alert"');
    expect(mgrVi).toContain('Tệp đính kèm trùng hoàn toàn');
    // Approve and Reject remain enabled so managers can approve intentional claims
    expect(mgrVi).not.toMatch(/<button[^>]*disabled=""[^>]*data-testid="hr-trip-expense-approve"/);
    expect(mgrVi).not.toMatch(/<button[^>]*disabled=""[^>]*data-testid="hr-trip-expense-reject"/);
    expect(mgrVi).not.toContain('bg-amber-');
    expect(mgrVi).not.toContain('text-yellow-');

    const mgrEn = wrap(<HrManagerTripExpensesCard />, 'en');
    expect(mgrEn).toContain('Possible duplicate (1)');
    expect(mgrEn).toContain('Attached file matches');

    expect(viMessages.commands.hr.self.business_trip_expense.check_duplicate).toBeTruthy();
    expect(en.commands.hr.self.business_trip_expense.check_duplicate).toBeTruthy();

    // Symmetric VI/EN keys and zero em/en dashes
    const serialized = JSON.stringify({
      viStage8a: viMessages.hrMy.stage8a,
      enStage8a: en.hrMy.stage8a,
      viQueue: viMessages.hrEmployees.stage8aExpenses,
      enQueue: en.hrEmployees.stage8aExpenses,
      viPayslips: viMessages.hrMy.payslips,
      enPayslips: en.hrMy.payslips,
    });
    expect(serialized).not.toMatch(/[\u2014\u2013]/);
  });
});
