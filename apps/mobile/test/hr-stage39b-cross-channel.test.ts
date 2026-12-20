// SPDX-License-Identifier: AGPL-3.0-only
// Stage 39B Slice 5 (S39B-5, #10654): Mobile cross-channel security & compliance suite covering:
//   - Zero new apps/mobile/package.json dependencies
//   - Zero-setup single-location branch hiding (workLocations.length === 0)
//   - Strict branch-manager salary isolation in HrTeamConsoleView + 0 RPCs on member/viewer settle
//   - All 5 cache-purge triggers and receipt-buffer memory wipes (both purge helper and OCR action)
//   - AI-off OCR fallback, Ly deterministic checks (llmCost: 0), and Ops Pulse / deep-link routing
//   - Strict Vy-only #1210 compliance (zero "Hoi Ly" / "Ask Ly" buttons or coworker chat drawers)
//   - Strict vi/en i18n parity, full Vietnamese diacritics, zero em/en dashes
//   - hygiene.test.ts compliance (zero @ludy/kernel-contract, @ludy/l10n-vn, Buffer, console, storage leaks)
import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createTranslator } from '../src/i18n.ts';
import type { ReceiptBlobPort } from '../src/platform/media.ts';
import { parseNativePushRoute } from '../src/push/deep-link.ts';
import { HR_OPS_PULSE_MESSAGES } from '../src/screens/hr/i18n-ops-pulse.ts';
import { HR_STAFF_EXPENSES_MESSAGES } from '../src/screens/hr/i18n-staff-expenses.ts';
import {
  actionFeedBriefMessageKey,
  actionFeedItemTitleKey,
  resolveActionFeedNavigation,
} from '../src/screens/hr/ops-pulse-model.ts';
import {
  runHrStaffExpenseOcrAutofill,
  settleHrStaffExpenseViaPayroll,
  settleHrStaffExpenseViaVoucher,
} from '../src/screens/hr/staff-expense-actions.ts';
import {
  HR_SELF_STAFF_EXPENSES_QUERY_PREFIX,
  HR_STAFF_EXPENSES_QUERY_PREFIX,
  STAFF_EXPENSE_CACHE_PURGE_TRIGGERS,
  buildDeterministicStaffExpenseBrief,
  buildDeterministicStaffExpenseChecks,
  buildSelfStaffExpenseSubmitInput,
  buildSelfStaffExpenseUpdateDraftInput,
  canOwnerSettleStaffExpense,
  hrSelfStaffExpensesQueryKey,
  hrStaffExpensesQueryKey,
  isMissingVatInvoiceRisk,
  purgeStaffExpenseQueriesForTrigger,
  shouldShowBranchPicker,
  staffExpenseOcrAiReasonMessageKey,
  summarizeStaffExpensesForMonth,
  wipeReceiptBytesBuffer,
  type HrStaffExpenseView,
} from '../src/screens/hr/staff-expense-model.ts';

const MOBILE_ROOT = join(import.meta.dirname, '..');
const MOBILE_SRC = join(MOBILE_ROOT, 'src');

const LE_ID = '00000000-0000-4000-8000-000000039b01';
const EMP_ID = '00000000-0000-4000-8000-000000039b02';
const CLAIM_ID_1 = '00000000-0000-4000-8000-000000039b11';
const CLAIM_ID_2 = '00000000-0000-4000-8000-000000039b12';
const BRANCH_A_ID = '00000000-0000-4000-8000-000000039b21';
const SAMPLE_SHA256 = 'c'.repeat(64);

const STAGE_39B_MOBILE_FILES = [
  'src/screens/hr/HrStaffExpenseSection.tsx',
  'src/screens/hr/HrStaffExpenseApprovalSection.tsx',
  'src/screens/hr/HrTeamConsoleView.tsx',
  'src/screens/hr/HrOpsCommandView.tsx',
  'src/screens/hr/HrTripsAdvanceView.tsx',
  'src/screens/hr/HrWorkspaceScreen.tsx',
  'src/screens/hr/staff-expense-model.ts',
  'src/screens/hr/staff-expense-actions.ts',
  'src/screens/hr/i18n-staff-expenses.ts',
  'src/screens/hr/i18n-ops-pulse.ts',
  'src/screens/hr/ops-pulse-model.ts',
] as const;

const PINNED_MOBILE_DEPENDENCIES = [
  '@ludy/client',
  '@tanstack/react-query',
  'expo',
  'expo-audio',
  'expo-crypto',
  'expo-file-system',
  'expo-local-authentication',
  'expo-secure-store',
  'expo-web-browser',
  'react',
  'react-native',
] as const;

const PINNED_MOBILE_DEV_DEPENDENCIES = ['@types/react'] as const;

const VI_DIACRITIC_RE = /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;
const ASCII_STRIPPED_VI_RE =
  /\b(khoan chi|chi phi|quy lat vat|hoan ung|quyet toan|chi nhanh|hoa don|bien lai|nhan vien|quan ly|duyet chi|phieu chi)\b/i;

function stripJsComments(source: string): string {
  return source.replace(
    /("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    (_match, stringLiteral: string | undefined) => stringLiteral ?? '',
  );
}

function collectSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      files.push(...collectSourceFiles(full));
    } else if (full.endsWith('.ts') || full.endsWith('.tsx')) {
      files.push(full);
    }
  }
  return files;
}

function extractPlaceholders(text: string): string[] {
  return [...new Set([...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]!))].sort();
}

function makeClaim(overrides?: Partial<HrStaffExpenseView>): HrStaffExpenseView {
  return {
    id: CLAIM_ID_1,
    legalEntityId: LE_ID,
    employeeId: EMP_ID,
    employeeName: 'Trần Minh Khôi',
    departmentId: null,
    departmentName: null,
    workLocationId: BRANCH_A_ID,
    workLocationName: 'Chi nhánh Quận 1',
    category: 'branch_petty_cash',
    expenseOn: '2026-12-10',
    amount: '350000',
    vendorName: 'Cửa hàng nước uống Q1',
    invoiceNumber: null,
    hasVatInvoice: false,
    description: 'Mua nước uống quầy',
    receipt: {
      filename: 'water.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 2048,
      sha256: SAMPLE_SHA256,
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
    missingVatInvoiceWarning: true,
    duplicateWarning: false,
    duplicateMatchCount: 0,
    duplicateReasons: [],
    ...overrides,
  };
}

describe('HR Stage 39B S39B-5 Mobile cross-channel security & compliance verification (#10654)', () => {
  it('enforces zero new apps/mobile/package.json dependencies', () => {
    const pkg = JSON.parse(readFileSync(join(MOBILE_ROOT, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(Object.keys(pkg.dependencies ?? {}).sort()).toEqual([...PINNED_MOBILE_DEPENDENCIES].sort());
    expect(Object.keys(pkg.devDependencies ?? {}).sort()).toEqual([...PINNED_MOBILE_DEV_DEPENDENCIES].sort());
  });

  it('enforces zero-setup single-location branch hiding (workLocations.length === 0)', () => {
    expect(shouldShowBranchPicker([])).toBe(false);
    expect(shouldShowBranchPicker(null)).toBe(false);
    expect(shouldShowBranchPicker(undefined)).toBe(false);
    expect(shouldShowBranchPicker([{ id: BRANCH_A_ID, code: 'CN-Q1', name: 'Chi nhánh Q1' }])).toBe(true);

    // Payload builders omit workLocationId when undefined (single-location) and preserve explicit null
    const submitPayload = buildSelfStaffExpenseSubmitInput({
      category: 'transport_grab',
      expenseOn: '2026-12-10',
      amount: '150000',
      workLocationId: undefined,
      saveAsDraft: false,
    });
    expect(submitPayload.ok).toBe(true);
    if (submitPayload.ok) {
      expect('workLocationId' in submitPayload.payload).toBe(false);
    }
    const submitExplicitNull = buildSelfStaffExpenseSubmitInput({
      category: 'transport_grab',
      expenseOn: '2026-12-10',
      amount: '150000',
      workLocationId: null,
      saveAsDraft: false,
    });
    expect(submitExplicitNull.ok).toBe(true);
    if (submitExplicitNull.ok) {
      expect(submitExplicitNull.payload.workLocationId).toBeNull();
    }

    const updatePayload = buildSelfStaffExpenseUpdateDraftInput({
      claimId: CLAIM_ID_1,
      category: 'transport_grab',
      expenseOn: '2026-12-10',
      amount: '175000',
      hasVatInvoice: false,
      workLocationId: undefined,
    });
    expect(updatePayload.ok).toBe(true);
    if (updatePayload.ok) {
      expect('workLocationId' in updatePayload.payload).toBe(false);
    }

    const sectionSrc = stripJsComments(
      readFileSync(join(MOBILE_ROOT, 'src/screens/hr/HrStaffExpenseSection.tsx'), 'utf8'),
    );
    expect(sectionSrc).toContain('shouldShowBranchPicker');
  });

  it('enforces strict branch-manager salary isolation in HrTeamConsoleView and blocks settlement for member/viewer with 0 RPCs', async () => {
    expect(canOwnerSettleStaffExpense('owner')).toBe(true);
    expect(canOwnerSettleStaffExpense('admin')).toBe(true);
    expect(canOwnerSettleStaffExpense('member')).toBe(false);
    expect(canOwnerSettleStaffExpense('viewer')).toBe(false);

    const settlePayrollRpc = vi.fn();
    const settleVoucherRpc = vi.fn();
    const fakeClient = {
      hr: {
        staffExpense: {
          settlePayroll: settlePayrollRpc,
          settleVoucher: settleVoucherRpc,
        },
      },
    } as unknown as LudyClient;

    for (const deniedRole of ['member', 'viewer'] as const) {
      const pRes = await settleHrStaffExpenseViaPayroll(
        { client: fakeClient, isOffline: false },
        { claimId: CLAIM_ID_1, settlementMonth: '2026-12' },
        deniedRole,
      );
      expect(pRes).toEqual({ ok: false, reason: 'forbidden' });

      const vRes = await settleHrStaffExpenseViaVoucher(
        { client: fakeClient, isOffline: false },
        { claimId: CLAIM_ID_1, voucherType: 'bank_debit' },
        deniedRole,
      );
      expect(vRes).toEqual({ ok: false, reason: 'forbidden' });
    }
    expect(settlePayrollRpc).not.toHaveBeenCalled();
    expect(settleVoucherRpc).not.toHaveBeenCalled();

    // Static isolation audit on HrTeamConsoleView & HrStaffExpenseApprovalSection
    const teamConsoleSrc = stripJsComments(
      readFileSync(join(MOBILE_ROOT, 'src/screens/hr/HrTeamConsoleView.tsx'), 'utf8'),
    );
    expect(teamConsoleSrc).toContain('HrStaffExpenseApprovalSection');
    expect(teamConsoleSrc).toMatch(/mode\s*=\s*["']branch["']/);
    expect(teamConsoleSrc).not.toMatch(
      /branchCost|payroll\.runs|payroll\.employment|payroll\.line|attendancePay\.preview|settlePayroll|settleVoucher|exportXlsx|baseWage|grossVnd|employerCostVnd/,
    );

    const approvalSrc = stripJsComments(
      readFileSync(join(MOBILE_ROOT, 'src/screens/hr/HrStaffExpenseApprovalSection.tsx'), 'utf8'),
    );
    expect(approvalSrc).toContain('canOwnerSettleStaffExpense');
    expect(approvalSrc).toContain('exceedsBranchCap');
  });

  it('enforces all 5 cache-purge triggers and receipt-buffer memory wipes across model, OCR action, and views', async () => {
    expect([...STAFF_EXPENSE_CACHE_PURGE_TRIGGERS]).toEqual([
      'tab-leave',
      'app-background',
      'org-switch',
      'session-revoked',
      'not-linked',
    ]);

    const qc = new QueryClient();
    const selfKey = hrSelfStaffExpensesQueryKey('https://api.example.test', 'hoa-mai', 'u-1');
    const approvalKey = hrStaffExpensesQueryKey('https://api.example.test', 'hoa-mai', 'u-1', 'branch');

    // Verify every single one of the 5 triggers purges caches and wipes receipt bytes in-place
    for (const trigger of STAFF_EXPENSE_CACHE_PURGE_TRIGGERS) {
      qc.setQueryData(selfKey, { items: [makeClaim()] });
      qc.setQueryData(approvalKey, { items: [makeClaim()] });
      const receiptBuf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]);

      purgeStaffExpenseQueriesForTrigger(qc, trigger, {
        includeApproval: true,
        receiptBytes: receiptBuf,
      });

      expect(
        qc.getQueriesData({ queryKey: [...HR_SELF_STAFF_EXPENSES_QUERY_PREFIX] }),
        `${trigger} purges self staff-expense cache`,
      ).toHaveLength(0);
      expect(
        qc.getQueriesData({ queryKey: [...HR_STAFF_EXPENSES_QUERY_PREFIX] }),
        `${trigger} purges approval staff-expense cache`,
      ).toHaveLength(0);
      expect(
        receiptBuf.every((b) => b === 0),
        `${trigger} zeroes receipt Uint8Array in-place`,
      ).toBe(true);
    }

    // Default not-linked trigger preserves approval queue for unlinked branch managers while purging self cache
    qc.setQueryData(selfKey, { items: [makeClaim()] });
    qc.setQueryData(approvalKey, { items: [makeClaim()] });
    purgeStaffExpenseQueriesForTrigger(qc, 'not-linked');
    expect(qc.getQueriesData({ queryKey: [...HR_SELF_STAFF_EXPENSES_QUERY_PREFIX] })).toHaveLength(0);
    expect(qc.getQueriesData({ queryKey: [...HR_STAFF_EXPENSES_QUERY_PREFIX] })).toHaveLength(1);

    // Direct wipeReceiptBytesBuffer handles both populated buffer and null/undefined safely
    const directBuf = new Uint8Array([1, 2, 3, 4, 5]);
    wipeReceiptBytesBuffer(directBuf);
    expect([...directBuf]).toEqual([0, 0, 0, 0, 0]);
    expect(() => wipeReceiptBytesBuffer(null)).not.toThrow();
    expect(() => wipeReceiptBytesBuffer(undefined)).not.toThrow();

    // OCR action wipes acquired receipt bytes in-place on both success (AI-off fallback) and RPC failure
    const pdfBytesOk = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a]);
    const acquiredRef: Array<Uint8Array | null> = [];
    const blobPortOk: ReceiptBlobPort = {
      readBytes: vi.fn(async () => pdfBytesOk),
    };
    const ocrClientAiOff = {
      hr: {
        self: {
          staffExpense: {
            ocrAutofill: vi.fn(async () => ({
              available: true,
              reason: 'ok' as const,
              receiptMeta: {
                filename: 'receipt.pdf',
                mimeType: 'application/pdf' as const,
                sizeBytes: pdfBytesOk.byteLength,
                sha256: SAMPLE_SHA256,
              },
              draft: {
                format: 'pdf' as const,
                category: 'transport_grab' as const,
                vendorName: 'Grab Vietnam',
                invoiceNumber: 'GRAB-01',
                expenseOn: '2026-12-10',
                amount: '250000',
                description: 'Cuốc xe gặp khách',
                textDetected: true,
                extractedChars: 64,
                detectedFieldCount: 4,
                ai: { ok: false, reason: 'off' as const },
                tainted: true as const,
                draftKind: 'proposal' as const,
                autoSaved: false as const,
                autonomousDecision: 'none' as const,
              },
              persistedRawImage: false as const,
              tainted: true as const,
              autoSaved: false as const,
            })),
          },
        },
      },
    } as unknown as LudyClient;

    const ocrOk = await runHrStaffExpenseOcrAutofill(
      { client: ocrClientAiOff, isOffline: false },
      {
        asset: {
          uri: 'file:///var/mobile/Containers/Data/tmp/receipt.pdf',
          filename: 'receipt.pdf',
          mimeType: 'application/pdf',
          sizeBytes: pdfBytesOk.byteLength,
        },
        blobPort: blobPortOk,
        onBytesAcquired: (b) => acquiredRef.push(b),
      },
    );
    expect(ocrOk.ok).toBe(true);
    if (ocrOk.ok) {
      expect(ocrOk.value.tainted).toBe(true);
      expect(ocrOk.value.autoSaved).toBe(false);
      expect(ocrOk.value.persistedRawImage).toBe(false);
      expect(ocrOk.value.draft?.ai).toEqual({ ok: false, reason: 'off' });
    }
    expect(pdfBytesOk.every((b) => b === 0), 'OCR success wipes pdfBytes in-place').toBe(true);
    expect(acquiredRef.at(-1)).toBeNull();

    // OCR failure path MUST also wipe receipt bytes in finally
    const pdfBytesErr = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a]);
    const ocrClientErr = {
      hr: {
        self: {
          staffExpense: {
            ocrAutofill: vi.fn(async () => {
              throw Object.assign(new Error('Service unavailable'), { status: 503 });
            }),
          },
        },
      },
    } as unknown as LudyClient;
    const ocrFail = await runHrStaffExpenseOcrAutofill(
      { client: ocrClientErr, isOffline: false },
      {
        asset: {
          uri: 'file:///var/mobile/Containers/Data/tmp/receipt-err.pdf',
          filename: 'receipt-err.pdf',
          mimeType: 'application/pdf',
          sizeBytes: pdfBytesErr.byteLength,
        },
        blobPort: { readBytes: vi.fn(async () => pdfBytesErr) },
      },
    );
    expect(ocrFail.ok).toBe(false);
    expect(pdfBytesErr.every((b) => b === 0), 'OCR failure wipes pdfBytes in-place').toBe(true);

    // Static wiring check across Mobile views for gcTime: 0, AppState, session.subscribe, and purge calls
    const selfSectionSrc = stripJsComments(
      readFileSync(join(MOBILE_ROOT, 'src/screens/hr/HrStaffExpenseSection.tsx'), 'utf8'),
    );
    expect(selfSectionSrc, 'HrStaffExpenseSection.tsx sets gcTime: 0').toContain('gcTime: 0');
    expect(selfSectionSrc, 'HrStaffExpenseSection.tsx subscribes AppState').toContain('AppState');
    expect(selfSectionSrc, 'HrStaffExpenseSection.tsx subscribes session').toContain('session.subscribe');
    expect(selfSectionSrc, 'HrStaffExpenseSection.tsx calls purgeStaffExpenseQueriesForTrigger').toContain(
      'purgeStaffExpenseQueriesForTrigger',
    );

    const approvalSectionSrc = stripJsComments(
      readFileSync(join(MOBILE_ROOT, 'src/screens/hr/HrStaffExpenseApprovalSection.tsx'), 'utf8'),
    );
    expect(approvalSectionSrc, 'HrStaffExpenseApprovalSection.tsx sets gcTime: 0').toContain('gcTime: 0');
    expect(approvalSectionSrc, 'HrStaffExpenseApprovalSection.tsx subscribes AppState').toContain('AppState');
    expect(approvalSectionSrc, 'HrStaffExpenseApprovalSection.tsx subscribes session').toContain('session.subscribe');
    expect(approvalSectionSrc, 'HrStaffExpenseApprovalSection.tsx calls purgeStaffExpenseApprovalQueries').toContain(
      'purgeStaffExpenseApprovalQueries',
    );
    const workspaceSrc = stripJsComments(readFileSync(join(MOBILE_ROOT, 'src/screens/hr/HrWorkspaceScreen.tsx'), 'utf8'));
    expect(workspaceSrc).toContain('purgeSelfStaffExpenseQueries');
    expect(workspaceSrc).toContain('purgeStaffExpenseApprovalQueries');
  });

  it('enforces AI-off OCR fallback, deterministic Ly checks (llmCost: 0), and cross-channel Ops Pulse / deep-link routing', () => {
    const tVi = createTranslator('vi');
    const tEn = createTranslator('en');
    for (const reason of ['off', 'budget', 'rate_limited', 'no_text', 'refused', 'unavailable'] as const) {
      const key = staffExpenseOcrAiReasonMessageKey(reason);
      expect(key, `OCR AI reason ${reason} maps to message key`).not.toBeNull();
      expect(tVi(key!).trim().length).toBeGreaterThan(0);
      expect(tEn(key!).trim().length).toBeGreaterThan(0);
    }

    // VAT risk threshold defaults to 200,000 VND
    expect(isMissingVatInvoiceRisk({ amount: '199999', hasVatInvoice: false })).toBe(false);
    expect(isMissingVatInvoiceRisk({ amount: '200000', hasVatInvoice: false })).toBe(true);
    expect(isMissingVatInvoiceRisk({ amount: '200000', hasVatInvoice: true })).toBe(false);

    const claims = [
      makeClaim({ id: CLAIM_ID_1, amount: '350000', duplicateWarning: true, missingVatInvoiceWarning: true }),
      makeClaim({ id: CLAIM_ID_2, amount: '150000', status: 'approved', missingVatInvoiceWarning: false }),
    ];
    const checksWithoutSoftCap = buildDeterministicStaffExpenseChecks(claims);
    expect(checksWithoutSoftCap.map((c) => c.code)).toEqual(['duplicate_receipt', 'missing_vat_invoice']);
    expect(checksWithoutSoftCap.every((c) => c.llmCost === 0)).toBe(true);

    const checksWithSoftCap = buildDeterministicStaffExpenseChecks(claims, 1);
    expect(checksWithSoftCap.map((c) => c.code)).toEqual([
      'duplicate_receipt',
      'monthly_soft_cap_alert',
      'missing_vat_invoice',
    ]);
    expect(checksWithSoftCap.every((c) => c.llmCost === 0)).toBe(true);

    const summary = summarizeStaffExpensesForMonth(claims, '2026-12');
    expect(summary.totals.submittedTotal).toBe('350000');
    expect(summary.totals.approvedTotal).toBe('150000');

    const detBrief = buildDeterministicStaffExpenseBrief({
      legalEntityId: LE_ID,
      month: '2026-12',
      scope: 'org',
      claims: summary.claims,
      totals: summary.totals,
      locale: 'vi',
      reason: 'off',
    });
    expect(detBrief.tainted).toBe(true);
    expect(detBrief.humanApprovalRequired).toBe(true);
    expect(detBrief.ai).toEqual({ ok: false, reason: 'off' });
    expect(detBrief.checks.every((c) => c.llmCost === 0)).toBe(true);

    // Ops Pulse & native push deep-link parity
    expect(actionFeedItemTitleKey('staff-expense-pending')).toBe('hr.ops.feed.items.staff-expense-pending');
    expect(actionFeedItemTitleKey('petty-cash-cap-warning')).toBe('hr.ops.feed.items.petty-cash-cap-warning');
    expect(actionFeedBriefMessageKey('staffExpensePending')).toBe('hr.ops.feed.brief.staffExpensePending');
    expect(actionFeedBriefMessageKey('pettyCashCapWarning')).toBe('hr.ops.feed.brief.pettyCashCapWarning');
    expect(
      resolveActionFeedNavigation(
        {
          id: 'staff-expense-pending',
          category: 'staff_expense_pending',
          href: '/hr/employees',
        },
        { canOpenTeam: true },
      ),
    ).toEqual({ kind: 'web-only', guidanceKey: 'hr.ops.feed.guidance.employees' });
    expect(
      resolveActionFeedNavigation(
        {
          id: 'petty-cash-cap-warning',
          category: 'petty_cash_cap_warning',
          href: '/hr/employees',
        },
        { canOpenTeam: true },
      ),
    ).toEqual({ kind: 'web-only', guidanceKey: 'hr.ops.feed.guidance.employees' });

    expect(
      parseNativePushRoute({ path: '/hoa-mai/hr/employees?tab=approvals&section=staff_expenses' }),
    ).toEqual({
      kind: 'hr',
      orgSlug: 'hoa-mai',
      tab: 'team',
    });
    expect(parseNativePushRoute({ kind: 'hr.approval_waiting', orgSlug: 'hoa-mai' })).toEqual({
      kind: 'hr',
      orgSlug: 'hoa-mai',
      tab: 'team',
    });
    expect(parseNativePushRoute({ path: '/hoa-mai/hr/my?tab=staff_expenses' })).toBeNull();
    expect(parseNativePushRoute('/hoa-mai/hr/employees?tab=approvals')).toBeNull();
  });

  it('enforces Vy-only #1210 compliance, strict vi/en i18n parity, and mobile hygiene rules', () => {
    // #1210 Vy-only & zero em/en dash audit across all Stage 39B Mobile files
    for (const rel of STAGE_39B_MOBILE_FILES) {
      const code = stripJsComments(readFileSync(join(MOBILE_ROOT, rel), 'utf8'));
      expect(code, `${rel} no Hoi Ly / Ask Ly / coworker chat (#1210)`).not.toMatch(
        /Hỏi Ly|Ask Ly|trợ lý Ly|assistant Ly|coworker-chat-drawer|ly-chat-drawer|chatbot/i,
      );
      expect(code, `${rel} no em/en dashes`).not.toMatch(/[\u2014\u2013]/);
      expect(code, `${rel} no Buffer usage in Hermes mobile`).not.toMatch(/\bBuffer\./);
    }

    // Strict vi/en i18n parity across HR_STAFF_EXPENSES_MESSAGES and S39B Ops Pulse keys
    const viKeys = Object.keys(HR_STAFF_EXPENSES_MESSAGES.vi).sort();
    const enKeys = Object.keys(HR_STAFF_EXPENSES_MESSAGES.en).sort();
    expect(viKeys).toEqual(enKeys);
    expect(viKeys.length).toBeGreaterThan(50);

    const opsPulseKeys = [
      'hr.ops.feed.items.staff-expense-pending',
      'hr.ops.feed.items.petty-cash-cap-warning',
      'hr.ops.feed.brief.staffExpensePending',
      'hr.ops.feed.brief.pettyCashCapWarning',
    ] as const;

    const pairs: Array<{ key: string; vi: string; en: string }> = [
      ...viKeys.map((k) => ({
        key: k,
        vi: HR_STAFF_EXPENSES_MESSAGES.vi[k as keyof typeof HR_STAFF_EXPENSES_MESSAGES.vi],
        en: HR_STAFF_EXPENSES_MESSAGES.en[k as keyof typeof HR_STAFF_EXPENSES_MESSAGES.en],
      })),
      ...opsPulseKeys.map((k) => ({
        key: k,
        vi: HR_OPS_PULSE_MESSAGES.vi[k],
        en: HR_OPS_PULSE_MESSAGES.en[k],
      })),
    ];

    let withDiacritics = 0;
    for (const pair of pairs) {
      expect(pair.vi.trim().length, `${pair.key} vi non-empty`).toBeGreaterThan(0);
      expect(pair.en.trim().length, `${pair.key} en non-empty`).toBeGreaterThan(0);
      expect(extractPlaceholders(pair.vi), `${pair.key} placeholder parity`).toEqual(extractPlaceholders(pair.en));
      expect(pair.vi, `${pair.key} vi no em/en dash`).not.toMatch(/[\u2014\u2013]/);
      expect(pair.en, `${pair.key} en no em/en dash`).not.toMatch(/[\u2014\u2013]/);
      expect(pair.vi, `${pair.key} vi full diacritics`).not.toMatch(ASCII_STRIPPED_VI_RE);
      expect(pair.vi, `${pair.key} vi #1210`).not.toMatch(/Hỏi Ly|Ask Ly|trợ lý Ly|chatbot/i);
      expect(pair.en, `${pair.key} en #1210`).not.toMatch(/Hỏi Ly|Ask Ly|assistant Ly|chatbot/i);
      if (VI_DIACRITIC_RE.test(pair.vi)) withDiacritics += 1;
    }
    expect(withDiacritics / pairs.length).toBeGreaterThanOrEqual(0.95);

    // hygiene.test.ts compliance across apps/mobile/src/**
    const allSrcFiles = collectSourceFiles(MOBILE_SRC);
    expect(allSrcFiles.length).toBeGreaterThan(0);
    for (const full of allSrcFiles) {
      const rel = full.slice(MOBILE_ROOT.length + 1);
      const code = stripJsComments(readFileSync(full, 'utf8'));
      expect(code, `${rel} must not import @ludy/kernel-contract`).not.toContain('@ludy/kernel-contract');
      expect(code, `${rel} must not import @ludy/l10n-vn`).not.toContain('@ludy/l10n-vn');
      expect(code, `${rel} must not use forbidden storage`).not.toMatch(
        /\b(AsyncStorage|localStorage|sessionStorage|expo-sqlite|MMKV)\b/,
      );
      expect(code, `${rel} must not use forbidden browser/webview APIs`).not.toMatch(
        /\b(WebView|Linking\.openURL|InAppBrowser)\b/,
      );
      expect(code, `${rel} must not call console.*`).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\s*\(/);
      if (rel !== 'src/platform/secure-store.ts') {
        expect(code, `${rel} must not import expo-secure-store`).not.toContain('expo-secure-store');
      }
      if (rel !== 'src/platform/audio-file-port.ts') {
        expect(code, `${rel} must not import expo-file-system`).not.toContain('expo-file-system');
      }
    }
  });
});
