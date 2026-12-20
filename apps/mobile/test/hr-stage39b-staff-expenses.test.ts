// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Stage 39B Slice 4 (issue #10653): Mobile Non-Trip Staff Daily Expenses,
// memory-only 5 MiB Ly OCR buffer wipe, single-location branch hiding, BigInt decimal-string math,
// branch-manager salary isolation + cap escalation, 5-trigger cache purge, Ly deterministic badges,
// @ludy/kernel-contract Zod sync, i18n parity, and #1210 Vy-only compliance.

import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createTranslator } from '../src/i18n.ts';
import type { ReceiptBlobPort, ReceiptMediaPort } from '../src/platform/media.ts';
import { HR_STAFF_EXPENSES_MESSAGES } from '../src/screens/hr/i18n-staff-expenses.ts';
import {
  approveHrStaffExpense,
  cancelHrSelfStaffExpense,
  checkHrStaffExpenseDuplicate,
  loadHrSelfStaffExpenses,
  loadHrStaffExpensesForApproval,
  pickReceiptForStaffExpense,
  rejectHrStaffExpense,
  requestHrStaffExpenseBrief,
  runHrStaffExpenseOcrAutofill,
  settleHrStaffExpenseViaPayroll,
  settleHrStaffExpenseViaVoucher,
  submitHrSelfStaffExpense,
  submitHrSelfStaffExpenseDraft,
  updateHrSelfStaffExpenseDraft,
} from '../src/screens/hr/staff-expense-actions.ts';
import {
  buildDeterministicStaffExpenseBrief,
  buildDeterministicStaffExpenseChecks,
  buildSelfStaffExpenseDuplicateCheckInput,
  buildSelfStaffExpenseDuplicateTupleKey,
  buildSelfStaffExpenseListInput,
  buildSelfStaffExpenseSubmitInput,
  buildSelfStaffExpenseUpdateDraftInput,
  buildStaffExpenseApprovalListInput,
  buildStaffExpenseBriefInput,
  buildStaffExpenseDecisionInput,
  buildStaffExpenseRefInput,
  buildStaffExpenseSettlePayrollInput,
  buildStaffExpenseSettleVoucherInput,
  canOwnerSettleStaffExpense,
  classifyStaffExpenseError,
  compareDecimalStrings,
  HR_SELF_STAFF_EXPENSES_QUERY_PREFIX,
  HR_STAFF_EXPENSE_CATEGORIES,
  HR_STAFF_EXPENSE_RECEIPT_MAX_BYTES,
  HR_STAFF_EXPENSES_QUERY_PREFIX,
  hrSelfStaffExpensesQueryKey,
  hrStaffExpensesQueryKey,
  isMissingVatInvoiceRisk,
  normalizeStaffExpenseMoneyInput,
  parseMoneyToMinorUnits,
  purgeSelfStaffExpenseQueries,
  purgeStaffExpenseApprovalQueries,
  purgeStaffExpenseQueriesForTrigger,
  resolveEffectivePolicyForClaim,
  shouldShowBranchPicker,
  STAFF_EXPENSE_CACHE_PURGE_TRIGGERS,
  staffExpenseBriefAiReasonMessageKey,
  staffExpenseCategoryMessageKey,
  staffExpenseCheckCodeMessageKey,
  staffExpenseDuplicateReasonMessageKey,
  staffExpenseFailureMessageKey,
  staffExpenseOcrAiReasonMessageKey,
  staffExpenseSettlementModeMessageKey,
  staffExpenseStatusBadgeTone,
  staffExpenseStatusMessageKey,
  summarizeStaffExpensesForMonth,
  wipeReceiptBytesBuffer,
  type HrStaffExpensePolicyView,
  type HrStaffExpenseView,
} from '../src/screens/hr/staff-expense-model.ts';

interface SafeParseResult {
  success: boolean;
  error?: unknown;
}

interface ContractSchema {
  safeParse: (value: unknown) => SafeParseResult;
}

interface HrStage39bContractExports {
  zHrSelfStaffExpenseList: ContractSchema;
  zHrSelfStaffExpenseDuplicateCheck: ContractSchema;
  zHrSelfStaffExpenseSubmit: ContractSchema;
  zHrSelfStaffExpenseUpdateDraft: ContractSchema;
  zHrStaffExpenseRef: ContractSchema;
  zHrStaffExpenseOcrAutofillInput: ContractSchema;
  zHrStaffExpenseList: ContractSchema;
  zHrStaffExpenseApprove: ContractSchema;
  zHrStaffExpenseReject: ContractSchema;
  zHrStaffExpenseBriefAsk: ContractSchema;
  zHrStaffExpenseSettlePayroll: ContractSchema;
  zHrStaffExpenseSettleVoucher: ContractSchema;
}

const MOBILE_ROOT = join(import.meta.dirname, '..');
const REPO_ROOT = join(MOBILE_ROOT, '..', '..');

const CLAIM_ID = '00000000-0000-4000-8000-000000039b01';
const EMPLOYEE_ID = '00000000-0000-4000-8000-000000039b02';
const LOCATION_A_ID = '00000000-0000-4000-8000-000000039b03';
const LOCATION_B_ID = '00000000-0000-4000-8000-000000039b04';
const LEGAL_ENTITY_ID = '00000000-0000-4000-8000-000000039b05';
const POLICY_ORG_ID = '00000000-0000-4000-8000-000000039b06';
const POLICY_BRANCH_ID = '00000000-0000-4000-8000-000000039b07';
const SAMPLE_SHA256 = 'b'.repeat(64);

interface PackageManifest {
  exports?: Record<string, string | { default?: string; import?: string }>;
  main?: string;
}

function resolvePackageEntry(packageRelDir: string): string {
  const packageDir = join(REPO_ROOT, packageRelDir);
  const pkg = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as PackageManifest;
  const rootExport = pkg.exports?.['.'];
  const entry =
    typeof rootExport === 'string'
      ? rootExport
      : typeof rootExport === 'object' && rootExport !== null
        ? (rootExport.import ?? rootExport.default)
        : pkg.main;
  if (typeof entry !== 'string' || entry.length === 0) {
    throw new Error(`Missing package root entry in ${packageRelDir}/package.json`);
  }
  return pathToFileURL(join(packageDir, entry)).href;
}

async function loadContract(): Promise<HrStage39bContractExports> {
  const url = resolvePackageEntry('packages/kernel-contract');
  return (await import(/* @vite-ignore */ url)) as HrStage39bContractExports;
}

function makeJpegBytes(totalSize = 32): Uint8Array {
  const bytes = new Uint8Array(totalSize);
  bytes[0] = 0xff;
  bytes[1] = 0xd8;
  bytes[2] = 0xff;
  bytes[3] = 0xe0;
  for (let i = 4; i < totalSize; i += 1) {
    bytes[i] = (i * 19 + 7) & 0xff;
  }
  return bytes;
}

function makePdfBytes(totalSize = 24): Uint8Array {
  const bytes = new Uint8Array(totalSize);
  const header = [0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37];
  for (let i = 0; i < header.length && i < totalSize; i += 1) {
    bytes[i] = header[i] ?? 0;
  }
  for (let i = header.length; i < totalSize; i += 1) {
    bytes[i] = 0x41 + (i % 26);
  }
  return bytes;
}

function makeClaim(overrides?: Partial<HrStaffExpenseView>): HrStaffExpenseView {
  return {
    id: CLAIM_ID,
    legalEntityId: LEGAL_ENTITY_ID,
    employeeId: EMPLOYEE_ID,
    employeeName: 'Nguyen Van A',
    departmentId: null,
    departmentName: 'Operations',
    workLocationId: LOCATION_A_ID,
    workLocationName: 'Branch Q1',
    category: 'transport_grab',
    expenseOn: '2026-12-20',
    amount: '350000',
    vendorName: 'Grab',
    invoiceNumber: 'INV-39B-01',
    hasVatInvoice: false,
    description: 'Client site transport',
    receipt: null,
    ocrSuggested: true,
    status: 'submitted',
    settlementMode: null,
    settlementMonth: null,
    payrollRunId: null,
    financeProposalId: null,
    settledAt: null,
    reviewedBy: null,
    reviewedAt: null,
    decisionNote: null,
    createdAt: '2026-12-20T09:00:00.000Z',
    updatedAt: '2026-12-20T09:00:00.000Z',
    canEditDraft: false,
    canSubmitDraft: false,
    canCancel: true,
    canApprove: true,
    canReject: true,
    exceedsBranchCap: false,
    branchCapVnd: '2000000',
    missingVatInvoiceWarning: true,
    duplicateWarning: false,
    duplicateMatchCount: 0,
    duplicateReasons: [],
    ...overrides,
  };
}

function makeMockClient(overrides?: {
  selfList?: ReturnType<typeof vi.fn>;
  checkDuplicate?: ReturnType<typeof vi.fn>;
  submit?: ReturnType<typeof vi.fn>;
  updateDraft?: ReturnType<typeof vi.fn>;
  submitDraft?: ReturnType<typeof vi.fn>;
  cancel?: ReturnType<typeof vi.fn>;
  ocrAutofill?: ReturnType<typeof vi.fn>;
  adminList?: ReturnType<typeof vi.fn>;
  approve?: ReturnType<typeof vi.fn>;
  reject?: ReturnType<typeof vi.fn>;
  brief?: ReturnType<typeof vi.fn>;
  settlePayroll?: ReturnType<typeof vi.fn>;
  settleVoucher?: ReturnType<typeof vi.fn>;
}): LudyClient {
  return {
    hr: {
      self: {
        staffExpense: {
          list: overrides?.selfList ?? vi.fn(),
          checkDuplicate: overrides?.checkDuplicate ?? vi.fn(),
          submit: overrides?.submit ?? vi.fn(),
          updateDraft: overrides?.updateDraft ?? vi.fn(),
          submitDraft: overrides?.submitDraft ?? vi.fn(),
          cancel: overrides?.cancel ?? vi.fn(),
          ocrAutofill: overrides?.ocrAutofill ?? vi.fn(),
        },
      },
      staffExpense: {
        list: overrides?.adminList ?? vi.fn(),
        approve: overrides?.approve ?? vi.fn(),
        reject: overrides?.reject ?? vi.fn(),
        brief: overrides?.brief ?? vi.fn(),
        settlePayroll: overrides?.settlePayroll ?? vi.fn(),
        settleVoucher: overrides?.settleVoucher ?? vi.fn(),
      },
    },
  } as unknown as LudyClient;
}

describe('Receipt memory-only 5 MiB cap and immediate buffer zeroing', () => {
  it('zeroes in-memory receipt bytes immediately after OCR encode and on RPC failure', async () => {
    const rawBytes = makeJpegBytes(64);
    const ocrAutofill = vi.fn().mockResolvedValue({
      available: true,
      reason: 'ok',
      receiptMeta: {
        filename: 'grab-receipt.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 64,
        sha256: SAMPLE_SHA256,
      },
      draft: null,
      persistedRawImage: false,
      tainted: true,
      autoSaved: false,
    });
    const client = makeMockClient({ ocrAutofill });
    const acquiredEvents: Array<Uint8Array | null> = [];

    const outcome = await runHrStaffExpenseOcrAutofill(
      { client },
      {
        asset: {
          uri: 'file:///tmp/grab-receipt.jpg',
          filename: 'grab-receipt.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: 64,
          bytes: rawBytes,
        },
        onBytesAcquired: (b) => acquiredEvents.push(b),
      },
    );

    expect(outcome.ok).toBe(true);
    expect(ocrAutofill).toHaveBeenCalledTimes(1);
    expect(rawBytes.every((b) => b === 0)).toBe(true);
    expect(acquiredEvents[0]).toBe(rawBytes);
    expect(acquiredEvents.at(-1)).toBeNull();

    // Error path must also zero the bytes in finally
    const failBytes = makePdfBytes(48);
    const failingOcr = vi.fn().mockRejectedValue({
      code: 'RATE_LIMITED',
      status: 429,
      message: 'Too many requests',
    });
    const failOutcome = await runHrStaffExpenseOcrAutofill(
      { client: makeMockClient({ ocrAutofill: failingOcr }) },
      {
        asset: {
          uri: 'file:///tmp/invoice.pdf',
          filename: 'invoice.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 48,
          bytes: failBytes,
        },
      },
    );
    expect(failOutcome).toMatchObject({ ok: false, reason: 'rate-limited' });
    expect(failBytes.every((b) => b === 0)).toBe(true);

    // Memory-only bytes with empty URI string must be accepted (no false URI rejection) and zeroed
    const memOnlyBytes = makeJpegBytes(32);
    const memOnlyOcr = vi.fn().mockResolvedValue({
      available: true,
      reason: 'ok',
      receiptMeta: {
        filename: 'memory-only.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 32,
        sha256: SAMPLE_SHA256,
      },
      draft: null,
      persistedRawImage: false,
      tainted: true,
      autoSaved: false,
    });
    const memOnlyOutcome = await runHrStaffExpenseOcrAutofill(
      { client: makeMockClient({ ocrAutofill: memOnlyOcr }) },
      {
        asset: {
          uri: '   ',
          filename: 'memory-only.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: 32,
          bytes: memOnlyBytes,
        },
      },
    );
    expect(memOnlyOutcome.ok).toBe(true);
    expect(memOnlyBytes.every((b) => b === 0)).toBe(true);
  });

  it('rejects oversized (>5 MiB), unsafe URI, and invalid magic-byte receipts with zero RPC calls and wipes buffer', async () => {
    const ocrAutofill = vi.fn();
    const client = makeMockClient({ ocrAutofill });

    // Oversized (> 5 MiB) via declared size
    const oversized = await runHrStaffExpenseOcrAutofill(
      { client },
      {
        asset: {
          uri: 'file:///tmp/huge.jpg',
          filename: 'huge.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: HR_STAFF_EXPENSE_RECEIPT_MAX_BYTES + 1,
        },
      },
    );
    expect(oversized).toEqual({ ok: false, reason: 'receipt-too-large' });

    // Unsafe remote URI
    const unsafeUri = await runHrStaffExpenseOcrAutofill(
      { client },
      {
        asset: {
          uri: 'https://evil.example/receipt.jpg',
          filename: 'receipt.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: 32,
        },
      },
    );
    expect(unsafeUri).toEqual({ ok: false, reason: 'receipt-invalid-source' });

    // Unsupported magic bytes via blobPort (and buffer still zeroed!)
    const bogusBytes = new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08]);
    const blobPort: ReceiptBlobPort = {
      readBytes: vi.fn().mockResolvedValue(bogusBytes),
    };
    const unsupported = await runHrStaffExpenseOcrAutofill(
      { client },
      {
        asset: {
          uri: 'content://media/receipts/1',
          filename: 'script.bin',
          mimeType: 'application/octet-stream',
          sizeBytes: bogusBytes.byteLength,
        },
        blobPort,
      },
    );
    expect(unsupported).toEqual({ ok: false, reason: 'receipt-unsupported-type' });
    expect(bogusBytes.every((b) => b === 0)).toBe(true);
    expect(ocrAutofill).not.toHaveBeenCalled();

    // Direct buffer wipe helper
    const scratch = new Uint8Array([9, 8, 7]);
    wipeReceiptBytesBuffer(scratch);
    expect(Array.from(scratch)).toEqual([0, 0, 0]);
  });

  it('degrades gracefully when ReceiptMediaPort camera or library is unavailable', async () => {
    const unavailablePort: ReceiptMediaPort = {
      isCameraAvailable: () => false,
      isLibraryAvailable: () => false,
      capturePhoto: vi.fn(),
      pickImage: vi.fn(),
    };
    expect(await pickReceiptForStaffExpense(unavailablePort, 'camera')).toEqual({
      status: 'unavailable',
    });
    expect(await pickReceiptForStaffExpense(unavailablePort, 'library')).toEqual({
      status: 'unavailable',
    });
  });
});

describe('Single-location branch hiding, policy precedence, and BigInt decimal-string math', () => {
  it('auto-hides branch picker when workLocations.length === 0 and shows it when branches exist', () => {
    expect(shouldShowBranchPicker([])).toBe(false);
    expect(shouldShowBranchPicker(null)).toBe(false);
    expect(shouldShowBranchPicker(undefined)).toBe(false);
    expect(
      shouldShowBranchPicker([{ id: LOCATION_A_ID, code: 'HCM-Q1', name: 'Branch Q1' }]),
    ).toBe(true);
  });

  it('parses and compares decimal strings using exact BigInt minor units without JS float loss', () => {
    expect(parseMoneyToMinorUnits('185000')).toBe(18500000n);
    expect(parseMoneyToMinorUnits('9999999999999999.99')).toBe(999999999999999999n);
    expect(parseMoneyToMinorUnits('9999999999999999.98')).toBe(999999999999999998n);
    expect(compareDecimalStrings('9999999999999999.99', '9999999999999999.98')).toBe(1);
    expect(compareDecimalStrings('200000', '200000.00')).toBe(0);
    expect(compareDecimalStrings('199999.99', '200000')).toBe(-1);
    expect(parseMoneyToMinorUnits('-100')).toBeNull();
    expect(parseMoneyToMinorUnits('12.345')).toBeNull();

    // Vietnamese locale: `.` thousands, `,` decimal
    expect(normalizeStaffExpenseMoneyInput('1.500.000', 'vi')).toEqual({
      ok: true,
      value: '1500000',
    });
    expect(normalizeStaffExpenseMoneyInput('185.000,50 ₫', 'vi')).toEqual({
      ok: true,
      value: '185000.5',
    });
    expect(normalizeStaffExpenseMoneyInput('1.50', 'vi')).toEqual({ ok: false });
    expect(normalizeStaffExpenseMoneyInput('0', 'vi')).toEqual({ ok: false });

    // English locale: `,` thousands, `.` decimal
    expect(normalizeStaffExpenseMoneyInput('1,500,000.25', 'en')).toEqual({
      ok: true,
      value: '1500000.25',
    });
    expect(normalizeStaffExpenseMoneyInput('1,50', 'en')).toEqual({ ok: false });
  });

  it('evaluates missing VAT risk threshold and branch policy override precedence', () => {
    expect(
      isMissingVatInvoiceRisk({
        amount: '200.000',
        hasVatInvoice: false,
        vatThresholdVnd: '200000',
        locale: 'vi',
      }),
    ).toBe(true);
    expect(
      isMissingVatInvoiceRisk({
        amount: '199.999',
        hasVatInvoice: false,
        vatThresholdVnd: '200000',
        locale: 'vi',
      }),
    ).toBe(false);
    expect(
      isMissingVatInvoiceRisk({
        amount: '500.000',
        hasVatInvoice: true,
        vatThresholdVnd: '200000',
        locale: 'vi',
      }),
    ).toBe(false);

    const policies: HrStaffExpensePolicyView[] = [
      {
        id: POLICY_ORG_ID,
        legalEntityId: LEGAL_ENTITY_ID,
        workLocationId: null,
        workLocationName: null,
        category: 'transport_grab',
        monthlySoftCapVnd: '3000000',
        branchManagerMaxApproveVnd: '2000000',
        vatInvoiceThresholdVnd: '200000',
        requireReceipt: false,
        active: true,
        isDefault: true,
        createdAt: '2026-12-20T00:00:00.000Z',
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
      {
        id: POLICY_BRANCH_ID,
        legalEntityId: LEGAL_ENTITY_ID,
        workLocationId: LOCATION_A_ID,
        workLocationName: 'Branch Q1',
        category: 'transport_grab',
        monthlySoftCapVnd: '2500000',
        branchManagerMaxApproveVnd: '1000000',
        vatInvoiceThresholdVnd: '200000',
        requireReceipt: true,
        active: true,
        isDefault: false,
        createdAt: '2026-12-20T00:00:00.000Z',
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
    ];

    expect(resolveEffectivePolicyForClaim(policies, 'transport_grab', LOCATION_A_ID)?.id).toBe(
      POLICY_BRANCH_ID,
    );
    expect(resolveEffectivePolicyForClaim(policies, 'transport_grab', LOCATION_B_ID)?.id).toBe(
      POLICY_ORG_ID,
    );
    expect(resolveEffectivePolicyForClaim(policies, 'transport_grab', null)?.id).toBe(
      POLICY_ORG_ID,
    );
    expect(resolveEffectivePolicyForClaim(policies, 'client_hospitality', LOCATION_A_ID)).toBeNull();
  });
});

describe('Branch-manager salary isolation, cap escalation, and owner-only settlement guards', () => {
  it('classifies all HR_STAFF_EXPENSE_* error codes including branch cap escalation and branch forbidden', () => {
    const cases: Array<[string, string]> = [
      ['HR_STAFF_EXPENSE_EXCEEDS_BRANCH_CAP', 'exceeds-branch-cap'],
      ['HR_STAFF_EXPENSE_BRANCH_FORBIDDEN', 'branch-forbidden'],
      ['HR_STAFF_EXPENSE_RECEIPT_REQUIRED', 'receipt-required'],
      ['HR_STAFF_EXPENSE_ALREADY_SETTLED', 'already-settled'],
      ['HR_STAFF_EXPENSE_FINANCE_UNAVAILABLE', 'finance-unavailable'],
      ['HR_STAFF_EXPENSE_PAYROLL_NOT_SYNCED', 'payroll-not-synced'],
      ['HR_STAFF_EXPENSE_INVALID_STATE', 'invalid-state'],
      ['HR_STAFF_EXPENSE_EMPLOYEE_INACTIVE', 'employee-ended'],
      ['HR_STAFF_EXPENSE_NOT_FOUND', 'not-found'],
      ['HR_RECEIPT_OCR_TOO_LARGE', 'receipt-too-large'],
      ['HR_RECEIPT_OCR_INVALID', 'receipt-unsupported-type'],
      ['RATE_LIMITED', 'rate-limited'],
    ];
    for (const [code, expectedReason] of cases) {
      const classified = classifyStaffExpenseError({ code, status: 400, message: code });
      expect(classified.reason, code).toBe(expectedReason);
      expect(staffExpenseFailureMessageKey(classified.reason)).toBeTruthy();
    }
  });

  it('refuses payroll and finance-voucher settlement for member/viewer with zero RPC calls', async () => {
    const settlePayroll = vi.fn();
    const settleVoucher = vi.fn();
    const client = makeMockClient({ settlePayroll, settleVoucher });

    expect(canOwnerSettleStaffExpense('owner')).toBe(true);
    expect(canOwnerSettleStaffExpense('admin')).toBe(true);
    expect(canOwnerSettleStaffExpense('member')).toBe(false);
    expect(canOwnerSettleStaffExpense('viewer')).toBe(false);

    expect(
      await settleHrStaffExpenseViaPayroll(
        { client },
        { claimId: CLAIM_ID, settlementMonth: '2026-12' },
        'member',
      ),
    ).toEqual({ ok: false, reason: 'forbidden' });
    expect(
      await settleHrStaffExpenseViaVoucher(
        { client },
        { claimId: CLAIM_ID, voucherType: 'cash_payment' },
        'viewer',
      ),
    ).toEqual({ ok: false, reason: 'forbidden' });
    expect(settlePayroll).not.toHaveBeenCalled();
    expect(settleVoucher).not.toHaveBeenCalled();

    // Owner succeeds
    settlePayroll.mockResolvedValue({
      claimId: CLAIM_ID,
      status: 'approved',
      settlementMode: 'payroll_reimbursement',
      settlementMonth: '2026-12',
      payrollRunId: null,
      settledAt: '2026-12-20T10:00:00.000Z',
      payrollSynced: true,
      skippedByManualOverride: false,
    });
    const settled = await settleHrStaffExpenseViaPayroll(
      { client },
      { claimId: CLAIM_ID, settlementMonth: '2026-12' },
      'owner',
    );
    expect(settled.ok).toBe(true);
    expect(settlePayroll).toHaveBeenCalledTimes(1);
  });

  it('enforces strict zero salary / payroll-cost queries in HrTeamConsoleView and HrStaffExpenseApprovalSection', () => {
    const forbiddenSalaryPattern =
      /branchCost|branch_cost|attendancePay|attendance_pay|loadHrBranchPayrollCost|loadHrAttendancePayPreview|HrBranchPayrollCostCard|HR_BRANCH_PAYROLL_COST_QUERY_PREFIX|HR_ATTENDANCE_PAY_QUERY_PREFIX|employerCostVnd|attendanceBonusVnd|perDayAllowanceVnd|netFloaterCostVnd|grossVnd|netVnd|baseWage|base_wage|hourlyRate|hourly_rate|laborCost/i;

    for (const rel of [
      'src/screens/hr/HrTeamConsoleView.tsx',
      'src/screens/hr/HrStaffExpenseApprovalSection.tsx',
    ]) {
      const src = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      const codeOnly = src
        .split('\n')
        .filter((line) => !line.trim().startsWith('//'))
        .join('\n');
      expect(codeOnly, rel).not.toMatch(forbiddenSalaryPattern);
    }
  });
});

describe('5-trigger cache purge and in-memory buffer wipe', () => {
  it('cancels and removes self and approval queries across all 5 triggers and zeroes receipt bytes', async () => {
    expect(STAFF_EXPENSE_CACHE_PURGE_TRIGGERS).toEqual([
      'tab-leave',
      'app-background',
      'org-switch',
      'session-revoked',
      'not-linked',
    ]);
    expect(HR_SELF_STAFF_EXPENSES_QUERY_PREFIX).toEqual(['hr', 'self-staff-expenses']);
    expect(HR_STAFF_EXPENSES_QUERY_PREFIX).toEqual(['hr', 'staff-expenses']);

    const qc = new QueryClient();
    const cancelSpy = vi.spyOn(qc, 'cancelQueries');
    const selfKey = hrSelfStaffExpensesQueryKey('https://ludy.vn', 'acme', 'u1');
    const approvalKey = hrStaffExpensesQueryKey(
      'https://ludy.vn',
      'acme',
      'u1',
      'owner',
      'submitted',
      '',
    );

    for (const trigger of STAFF_EXPENSE_CACHE_PURGE_TRIGGERS) {
      qc.setQueryData(selfKey, { items: [makeClaim()] });
      qc.setQueryData(approvalKey, { items: [makeClaim()] });
      const receiptBytes = makeJpegBytes(16);

      purgeStaffExpenseQueriesForTrigger(qc, trigger, { receiptBytes });

      expect(receiptBytes.every((b) => b === 0), trigger).toBe(true);
      expect(qc.getQueryData(selfKey), `self cleared on ${trigger}`).toBeUndefined();
      if (trigger === 'not-linked') {
        // Default not-linked keeps unlinked manager/owner approval cache intact
        expect(qc.getQueryData(approvalKey), 'approval preserved on not-linked').toBeDefined();
      } else {
        expect(qc.getQueryData(approvalKey), `approval cleared on ${trigger}`).toBeUndefined();
      }
    }

    // Explicit direct helpers
    qc.setQueryData(selfKey, { items: [] });
    qc.setQueryData(approvalKey, { items: [] });
    purgeSelfStaffExpenseQueries(qc);
    purgeStaffExpenseApprovalQueries(qc);
    expect(qc.getQueryData(selfKey)).toBeUndefined();
    expect(qc.getQueryData(approvalKey)).toBeUndefined();
    expect(cancelSpy).toHaveBeenCalled();
  });

  it('wires both query prefixes into HrWorkspaceScreen clearChildHrQueries and 5-trigger effects', () => {
    const workspaceSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrWorkspaceScreen.tsx'),
      'utf8',
    );
    const clearStart = workspaceSrc.indexOf('function clearChildHrQueries');
    const clearEnd = workspaceSrc.indexOf('function handleChildScopeRevoked');
    expect(clearStart).toBeGreaterThan(-1);
    expect(clearEnd).toBeGreaterThan(clearStart);

    const clearBlock = workspaceSrc.slice(clearStart, clearEnd);
    const [beforeTeam = '', afterTeam = ''] = clearBlock.split('if (includeTeam)');
    expect(beforeTeam).toContain('purgeSelfStaffExpenseQueries(qc)');
    expect(beforeTeam).toContain('HR_SELF_STAFF_EXPENSES_QUERY_PREFIX');
    expect(afterTeam).toContain('purgeStaffExpenseApprovalQueries(qc)');
    expect(afterTeam).toContain('HR_STAFF_EXPENSES_QUERY_PREFIX');

    // AppState + session.subscribe + tab leave + org switch present in workspace & sections
    expect(workspaceSrc).toContain("AppState.addEventListener('change'");
    expect(workspaceSrc).toContain('session.subscribe');

    const tripsViewSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrTripsAdvanceView.tsx'),
      'utf8',
    );
    expect(tripsViewSrc).toContain('HrStaffExpenseSection');
    expect(tripsViewSrc).toContain("'daily-expenses'");
    expect(tripsViewSrc).toContain('purgeSelfStaffExpenseQueries(qc)');

    const opsCmdSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrOpsCommandView.tsx'),
      'utf8',
    );
    expect(opsCmdSrc).toContain('HrStaffExpenseApprovalSection');
    expect(opsCmdSrc).toContain('purgeStaffExpenseApprovalQueries(qc)');

    const teamViewSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrTeamConsoleView.tsx'),
      'utf8',
    );
    expect(teamViewSrc).toContain('HrStaffExpenseApprovalSection');
    expect(teamViewSrc).toContain('purgeStaffExpenseApprovalQueries(qc)');
  });
});

describe('Ly deterministic badges and 100% AI-off fallback', () => {
  it('computes all 3 deterministic Ly risk badges at llmCost: 0 and builds AI-off fallback brief', () => {
    const claims: HrStaffExpenseView[] = [
      makeClaim({
        id: CLAIM_ID,
        duplicateWarning: true,
        duplicateMatchCount: 2,
        missingVatInvoiceWarning: true,
        exceedsBranchCap: true,
      }),
      makeClaim({
        id: '00000000-0000-4000-8000-000000039b99',
        status: 'cancelled',
        duplicateWarning: true,
        missingVatInvoiceWarning: true,
      }),
    ];

    const checks = buildDeterministicStaffExpenseChecks(claims, 1);
    expect(checks.map((c) => c.code)).toEqual([
      'duplicate_receipt',
      'monthly_soft_cap_alert',
      'missing_vat_invoice',
    ]);
    expect(checks.every((c) => c.llmCost === 0)).toBe(true);
    expect(checks[0]?.count).toBe(1);
    expect(checks[1]?.count).toBe(1);
    expect(checks[2]?.count).toBe(1);

    // Without server soft-cap evaluation, omit monthly_soft_cap_alert rather than reporting 0
    const localChecks = buildDeterministicStaffExpenseChecks(claims);
    expect(localChecks.map((c) => c.code)).toEqual(['duplicate_receipt', 'missing_vat_invoice']);

    const briefVi = buildDeterministicStaffExpenseBrief({
      legalEntityId: LEGAL_ENTITY_ID,
      month: '2026-12',
      scope: 'org',
      claims,
      totals: {
        draftTotal: '0',
        submittedTotal: '350000',
        approvedTotal: '0',
        rejectedTotal: '0',
      },
      locale: 'vi',
      reason: 'off',
    });
    expect(briefVi.tainted).toBe(true);
    expect(briefVi.humanApprovalRequired).toBe(true);
    expect(briefVi.ai).toEqual({ ok: false, reason: 'off' });
    expect(briefVi.highlights.length).toBeGreaterThanOrEqual(2);
    expect(briefVi.nextActions.length).toBeGreaterThanOrEqual(1);

    const briefEn = buildDeterministicStaffExpenseBrief({
      legalEntityId: LEGAL_ENTITY_ID,
      month: '2026-12',
      scope: 'org',
      claims,
      totals: {
        draftTotal: '0',
        submittedTotal: '350000',
        approvedTotal: '0',
        rejectedTotal: '0',
      },
      locale: 'en',
      reason: 'budget',
    });
    expect(briefEn.ai).toEqual({ ok: false, reason: 'budget' });
    expect(briefEn.summary).toContain('2026-12');

    // Month-scoped summarization filters out other months and sums using exact BigInt minor units
    const mixedClaims: HrStaffExpenseView[] = [
      makeClaim({ id: CLAIM_ID, expenseOn: '2026-12-05', status: 'submitted', amount: '125000.50' }),
      makeClaim({
        id: '00000000-0000-4000-8000-000000039b98',
        expenseOn: '2026-12-18',
        status: 'submitted',
        amount: '24999.50',
      }),
      makeClaim({
        id: '00000000-0000-4000-8000-000000039b97',
        expenseOn: '2026-12-19',
        status: 'approved',
        amount: '500000',
      }),
      makeClaim({
        id: '00000000-0000-4000-8000-000000039b96',
        expenseOn: '2026-11-30',
        status: 'approved',
        amount: '999999',
      }),
    ];
    const summarized = summarizeStaffExpensesForMonth(mixedClaims, '2026-12');
    expect(summarized.claims).toHaveLength(3);
    expect(summarized.totals).toEqual({
      draftTotal: '0',
      submittedTotal: '150000',
      approvedTotal: '500000',
      rejectedTotal: '0',
    });

    // Control chars in receipt filename are stripped cleanly without String.prototype.replaceAll
    const ctrlReceipt = buildSelfStaffExpenseSubmitInput(
      {
        category: 'transport_grab',
        expenseOn: '2026-12-20',
        amount: '100000',
        receipt: {
          filename: 'bill\u0000\u001b\n.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: 512,
          sha256: SAMPLE_SHA256,
        },
      },
      'vi',
    );
    expect(ctrlReceipt.ok).toBe(true);
    if (ctrlReceipt.ok) {
      expect(ctrlReceipt.payload.receipt?.filename).toBe('bill.jpg');
    }

    // updateDraft omits workLocationId when undefined so non-admin member drafts keep existing branch
    const memberDraftUpdate = buildSelfStaffExpenseUpdateDraftInput(
      {
        claimId: CLAIM_ID,
        category: 'transport_grab',
        expenseOn: '2026-12-20',
        amount: '100000',
        hasVatInvoice: false,
      },
      'vi',
    );
    expect(memberDraftUpdate.ok).toBe(true);
    if (memberDraftUpdate.ok) {
      expect('workLocationId' in memberDraftUpdate.payload).toBe(false);
    }

    // updateDraft preserves explicit null when owner/admin selects org-wide
    const ownerOrgDraftUpdate = buildSelfStaffExpenseUpdateDraftInput(
      {
        claimId: CLAIM_ID,
        category: 'transport_grab',
        expenseOn: '2026-12-20',
        amount: '100000',
        workLocationId: null,
        hasVatInvoice: false,
      },
      'vi',
    );
    expect(ownerOrgDraftUpdate.ok).toBe(true);
    if (ownerOrgDraftUpdate.ok) {
      expect(ownerOrgDraftUpdate.payload.workLocationId).toBeNull();
    }
  });
});

describe('@ludy/kernel-contract Zod sync and action wiring', () => {
  it('validates every Stage 39B mobile payload builder against kernel-contract Zod schemas', async () => {
    const contract = await loadContract();

    expect(
      contract.zHrSelfStaffExpenseList.safeParse(
        buildSelfStaffExpenseListInput({ status: 'submitted', limit: 50 }),
      ).success,
    ).toBe(true);

    const dupBuilt = buildSelfStaffExpenseDuplicateCheckInput({
      expenseOn: '2026-12-20',
      amount: '185.000',
      vendorName: 'Grab',
      invoiceNumber: 'INV-100',
      receiptSha256: SAMPLE_SHA256,
      excludeClaimId: CLAIM_ID,
      locale: 'vi',
    });
    expect(dupBuilt.ok).toBe(true);
    if (dupBuilt.ok) {
      expect(contract.zHrSelfStaffExpenseDuplicateCheck.safeParse(dupBuilt.payload).success).toBe(
        true,
      );
    }

    expect(
      buildSelfStaffExpenseDuplicateTupleKey({
        expenseOn: '2026-12-20',
        amount: '185.000',
        vendorName: 'Grab',
        invoiceNumber: 'INV-100',
        receiptSha256: SAMPLE_SHA256,
        locale: 'vi',
      }),
    ).toBe(`2026-12-20|185000|grab|inv-100|${SAMPLE_SHA256}|`);

    const submitBuilt = buildSelfStaffExpenseSubmitInput(
      {
        category: 'delivery_courier',
        expenseOn: '2026-12-20',
        amount: '250.000',
        workLocationId: LOCATION_A_ID,
        vendorName: 'Ahamove',
        invoiceNumber: 'AHA-99',
        hasVatInvoice: true,
        description: 'Urgent parcel delivery',
        receipt: {
          filename: 'aha.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: 1024,
          sha256: SAMPLE_SHA256,
        },
        ocrSuggested: true,
        saveAsDraft: false,
      },
      'vi',
    );
    expect(submitBuilt.ok).toBe(true);
    if (submitBuilt.ok) {
      expect(contract.zHrSelfStaffExpenseSubmit.safeParse(submitBuilt.payload).success).toBe(true);
    }

    // Explicit null workLocationId ("Organization wide") must be preserved in submit payload
    const submitOrgWide = buildSelfStaffExpenseSubmitInput(
      {
        category: 'branch_petty_cash',
        expenseOn: '2026-12-20',
        amount: '150.000',
        workLocationId: null,
      },
      'vi',
    );
    expect(submitOrgWide.ok).toBe(true);
    if (submitOrgWide.ok) {
      expect(submitOrgWide.payload.workLocationId).toBeNull();
      expect(contract.zHrSelfStaffExpenseSubmit.safeParse(submitOrgWide.payload).success).toBe(
        true,
      );
    }

    // OCR autofill input contract sync
    expect(
      contract.zHrStaffExpenseOcrAutofillInput.safeParse({
        fileName: 'receipt.jpg',
        mimeType: 'image/jpeg',
        fileBase64: '/9j/4AAQSkZJRg==',
      }).success,
    ).toBe(true);

    const updateBuilt = buildSelfStaffExpenseUpdateDraftInput(
      {
        claimId: CLAIM_ID,
        category: 'stationery_supplies',
        expenseOn: '2026-12-20',
        amount: '120000',
        workLocationId: null,
        vendorName: 'Fahasa',
        invoiceNumber: null,
        hasVatInvoice: false,
        description: 'A4 paper',
        receipt: null,
        ocrSuggested: false,
      },
      'vi',
    );
    expect(updateBuilt.ok).toBe(true);
    if (updateBuilt.ok) {
      expect(contract.zHrSelfStaffExpenseUpdateDraft.safeParse(updateBuilt.payload).success).toBe(
        true,
      );
    }

    expect(contract.zHrStaffExpenseRef.safeParse(buildStaffExpenseRefInput(CLAIM_ID)).success).toBe(
      true,
    );

    expect(
      contract.zHrStaffExpenseList.safeParse(
        buildStaffExpenseApprovalListInput({
          workLocationId: LOCATION_A_ID,
          status: 'submitted',
          month: '2026-12',
          limit: 100,
        }),
      ).success,
    ).toBe(true);

    const decisionBuilt = buildStaffExpenseDecisionInput(CLAIM_ID, 'Verified receipt');
    expect(decisionBuilt.ok).toBe(true);
    if (decisionBuilt.ok) {
      expect(contract.zHrStaffExpenseApprove.safeParse(decisionBuilt.payload).success).toBe(true);
      expect(contract.zHrStaffExpenseReject.safeParse(decisionBuilt.payload).success).toBe(true);
    }

    expect(
      contract.zHrStaffExpenseBriefAsk.safeParse(
        buildStaffExpenseBriefInput({
          workLocationId: LOCATION_A_ID,
          month: '2026-12',
          lang: 'vi',
        }),
      ).success,
    ).toBe(true);

    const payrollBuilt = buildStaffExpenseSettlePayrollInput(CLAIM_ID, '2026-12');
    expect(payrollBuilt.ok).toBe(true);
    if (payrollBuilt.ok) {
      expect(contract.zHrStaffExpenseSettlePayroll.safeParse(payrollBuilt.payload).success).toBe(
        true,
      );
    }

    const voucherBuilt = buildStaffExpenseSettleVoucherInput(CLAIM_ID, 'bank_debit');
    expect(voucherBuilt.ok).toBe(true);
    if (voucherBuilt.ok) {
      expect(contract.zHrStaffExpenseSettleVoucher.safeParse(voucherBuilt.payload).success).toBe(
        true,
      );
    }

    // Exercise action wrappers against mock client
    const selfList = vi.fn().mockResolvedValue({ items: [] });
    const checkDuplicate = vi.fn().mockResolvedValue({
      duplicateWarning: false,
      duplicateMatchCount: 0,
      duplicateReasons: [],
    });
    const submit = vi.fn().mockResolvedValue({ claimId: CLAIM_ID, status: 'submitted' });
    const updateDraft = vi.fn().mockResolvedValue({ claimId: CLAIM_ID, status: 'draft' });
    const submitDraft = vi.fn().mockResolvedValue({ claimId: CLAIM_ID, status: 'submitted' });
    const cancel = vi.fn().mockResolvedValue({ claimId: CLAIM_ID, status: 'cancelled' });
    const adminList = vi.fn().mockResolvedValue({ items: [], scope: 'org' });
    const approve = vi.fn().mockResolvedValue({ claimId: CLAIM_ID, status: 'approved' });
    const reject = vi.fn().mockResolvedValue({ claimId: CLAIM_ID, status: 'rejected' });
    const brief = vi.fn().mockResolvedValue({ ai: { ok: false, reason: 'off' } });
    const client = makeMockClient({
      selfList,
      checkDuplicate,
      submit,
      updateDraft,
      submitDraft,
      cancel,
      adminList,
      approve,
      reject,
      brief,
    });

    expect((await loadHrSelfStaffExpenses({ client })).ok).toBe(true);
    expect(
      (
        await checkHrStaffExpenseDuplicate(
          { client },
          { expenseOn: '2026-12-20', amount: '150000', locale: 'vi' },
        )
      ).ok,
    ).toBe(true);
    expect(
      (
        await submitHrSelfStaffExpense(
          { client },
          { category: 'transport_grab', expenseOn: '2026-12-20', amount: '150000' },
          'vi',
        )
      ).ok,
    ).toBe(true);
    expect(
      (
        await updateHrSelfStaffExpenseDraft(
          { client },
          {
            claimId: CLAIM_ID,
            category: 'transport_grab',
            expenseOn: '2026-12-20',
            amount: '150000',
            hasVatInvoice: false,
          },
          'vi',
        )
      ).ok,
    ).toBe(true);
    expect((await submitHrSelfStaffExpenseDraft({ client }, CLAIM_ID)).ok).toBe(true);
    expect((await cancelHrSelfStaffExpense({ client }, CLAIM_ID)).ok).toBe(true);
    expect((await loadHrStaffExpensesForApproval({ client })).ok).toBe(true);
    expect((await approveHrStaffExpense({ client }, CLAIM_ID)).ok).toBe(true);
    expect((await rejectHrStaffExpense({ client }, CLAIM_ID, 'Missing receipt')).ok).toBe(true);
    expect((await requestHrStaffExpenseBrief({ client }, { lang: 'vi' })).ok).toBe(true);
  });
});

describe('i18n parity, Vy-only #1210 compliance, and mobile hygiene guardrails', () => {
  it('maintains exact vi/en key and placeholder parity with zero em/en dashes or chatbot copy', () => {
    const viKeys = Object.keys(HR_STAFF_EXPENSES_MESSAGES.vi).sort();
    const enKeys = Object.keys(HR_STAFF_EXPENSES_MESSAGES.en).sort();
    expect(enKeys).toEqual(viKeys);

    const tVi = createTranslator('vi');
    const tEn = createTranslator('en');
    expect(tVi('hr.staffExpenses.tabLabel')).toBe('Chi phí hằng ngày');
    expect(tEn('hr.staffExpenses.tabLabel')).toBe('Daily expenses');

    for (const cat of HR_STAFF_EXPENSE_CATEGORIES) {
      expect(tVi(staffExpenseCategoryMessageKey(cat)).length).toBeGreaterThan(0);
      expect(tEn(staffExpenseCategoryMessageKey(cat)).length).toBeGreaterThan(0);
    }
    for (const status of ['draft', 'submitted', 'approved', 'rejected', 'cancelled'] as const) {
      expect(tVi(staffExpenseStatusMessageKey(status)).length).toBeGreaterThan(0);
      expect(staffExpenseStatusBadgeTone(status)).toBeTruthy();
    }
    for (const reason of ['invoice_tuple', 'receipt_sha256', 'vendor_tuple'] as const) {
      expect(tEn(staffExpenseDuplicateReasonMessageKey(reason)).length).toBeGreaterThan(0);
    }
    for (const code of [
      'duplicate_receipt',
      'monthly_soft_cap_alert',
      'missing_vat_invoice',
    ] as const) {
      expect(tVi(staffExpenseCheckCodeMessageKey(code), { count: '2' })).toContain('2');
    }
    for (const mode of ['payroll_reimbursement', 'finance_voucher'] as const) {
      expect(tVi(staffExpenseSettlementModeMessageKey(mode)).length).toBeGreaterThan(0);
    }
    for (const reason of ['ok', 'off', 'budget', 'rate_limited', 'refused', 'unavailable'] as const) {
      expect(tVi(staffExpenseBriefAiReasonMessageKey(reason)).length).toBeGreaterThan(0);
    }
    expect(staffExpenseOcrAiReasonMessageKey('ok')).toBeNull();
    expect(staffExpenseOcrAiReasonMessageKey('off')).toBe('hr.staffExpenses.ocr.aiState.off');

    for (const [key, viVal] of Object.entries(HR_STAFF_EXPENSES_MESSAGES.vi)) {
      const enVal = HR_STAFF_EXPENSES_MESSAGES.en[key as keyof typeof HR_STAFF_EXPENSES_MESSAGES.en];
      expect(viVal.trim(), `vi.${key}`).not.toBe('');
      expect(enVal.trim(), `en.${key}`).not.toBe('');
      expect(enVal.match(/\{\w+\}/g)?.sort() ?? [], key).toEqual(
        viVal.match(/\{\w+\}/g)?.sort() ?? [],
      );
      expect(viVal, `vi.${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(enVal, `en.${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(viVal, `vi.${key}`).not.toMatch(/assistant|trợ lý|chatbot|Hỏi Ly|Ask Ly/i);
      expect(enVal, `en.${key}`).not.toMatch(/assistant|trợ lý|chatbot|Hỏi Ly|Ask Ly/i);
    }

    const i18nSrc = readFileSync(join(MOBILE_ROOT, 'src', 'i18n.ts'), 'utf8');
    expect(i18nSrc).toContain('...HR_STAFF_EXPENSES_MESSAGES.vi');
    expect(i18nSrc).toContain('...HR_STAFF_EXPENSES_MESSAGES.en');
  });

  it('passes static hygiene, SPDX header, Vy-only #1210 compliance, and zero-prohibited-imports checks', () => {
    const newAndTouchedFiles = [
      'src/screens/hr/i18n-staff-expenses.ts',
      'src/screens/hr/staff-expense-model.ts',
      'src/screens/hr/staff-expense-actions.ts',
      'src/screens/hr/HrStaffExpenseSection.tsx',
      'src/screens/hr/HrStaffExpenseApprovalSection.tsx',
      'src/screens/hr/HrTripsAdvanceView.tsx',
      'src/screens/hr/HrTeamConsoleView.tsx',
      'src/screens/hr/HrOpsCommandView.tsx',
      'src/screens/hr/HrWorkspaceScreen.tsx',
    ];

    for (const rel of newAndTouchedFiles) {
      const content = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      const firstLine = content.split('\n', 1)[0] ?? '';
      const codeOnly = content
        .split('\n')
        .filter((line) => !line.trim().startsWith('//'))
        .join('\n');

      expect(firstLine, rel).toBe('// SPDX-License-Identifier: AGPL-3.0-only');
      expect(content, rel).not.toMatch(/[\u2014\u2013]/);
      expect(content, rel).not.toMatch(/assistant|trợ lý|chatbot|Hỏi Ly|Ask Ly/i);
      expect(content, rel).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
      expect(content, rel).not.toMatch(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
      );
      expect(codeOnly, rel).not.toMatch(/\bBuffer\b/);
      expect(codeOnly, rel).not.toMatch(/@ludy\/kernel-contract|@ludy\/l10n-vn/);
      expect(codeOnly, rel).not.toMatch(
        /AsyncStorage|async-storage|localStorage|sessionStorage|expo-secure-store|expo-file-system|WebView|Linking\.openURL/,
      );
      expect(codeOnly, rel).not.toMatch(
        /ListEmptyComponent=\{null\}|ListFooterComponent=\{null\}|ListHeaderComponent=\{null\}/,
      );
    }
  });
});
