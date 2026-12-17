// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for mobile HR Business Trips, pure-TS chunked base64 & 5 MiB memory-only Ly Receipt OCR,
// biometric-gated Salary Advance (Art. 101 cap + Ly deterministic fallback), hygiene, and
// @ludy/kernel-contract Zod sync (issue #9619).

import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createTranslator } from '../src/i18n.ts';
import type { ReceiptBlobPort, ReceiptMediaPort } from '../src/platform/media.ts';
import { HR_TRIPS_ADVANCE_MESSAGES } from '../src/screens/hr/i18n-trips-advance.ts';
import {
  cancelHrSelfBusinessTrip,
  cancelHrSelfSalaryAdvance,
  cancelHrSelfTripExpense,
  checkHrTripExpenseDuplicate,
  loadHrSelfBusinessTrips,
  loadHrSelfSalaryAdvances,
  loadHrSelfTripExpenses,
  pickReceiptForHrOcr,
  previewHrSelfSalaryAdvance,
  runHrReceiptOcrAutofill,
  submitHrSelfBusinessTrip,
  submitHrSelfSalaryAdvance,
  submitHrSelfTripExpense,
  submitHrSelfTripExpenseDraft,
  summarizeHrSelfSalaryAdvance,
} from '../src/screens/hr/trips-advance-actions.ts';
import {
  buildAdvanceCancelInput,
  buildExpenseDuplicateTupleKey,
  buildSelfAdvanceListInput,
  buildSelfAdvancePreviewInput,
  buildSelfAdvanceSubmitInput,
  buildSelfAdvanceSummaryInput,
  buildSelfTripExpenseSubmitInput,
  buildSelfTripExpensesListInput,
  buildSelfTripSubmitInput,
  buildSelfTripsListInput,
  buildTripCancelInput,
  buildTripExpenseDuplicateCheckInput,
  buildTripExpenseRefInput,
  classifyTripsAdvanceError,
  createSalaryAdvanceGate,
  encodeBytesToBase64Chunked,
  evaluateSalaryAdvanceSubmitGuard,
  HR_ADVANCE_CAP_OVERRIDE_MAX,
  HR_RECEIPT_OCR_MAX_BYTES,
  HR_SALARY_ADVANCE_QUERY_PREFIX,
  nextBusinessTripFormAfterSubmit,
  nextSalaryAdvanceFormAfterSubmit,
  normalizeNonNegativeMoneyInput,
  normalizePositiveMoneyInput,
  purgeSalaryAdvanceQueries,
  resolveSalaryAdvanceSummaryDisplay,
  tripsAdvanceFailureMessageKey,
  validateReceiptBytesForHrOcr,
  type HrSelfAdvancePreviewResult,
  type HrSelfAdvanceSummaryResult,
} from '../src/screens/hr/trips-advance-model.ts';

interface SafeParseResult {
  success: boolean;
  error?: unknown;
}

interface ContractSchema {
  safeParse: (value: unknown) => SafeParseResult;
}

interface HrTripsAdvanceContractExports {
  zHrSelfTripList: ContractSchema;
  zHrSelfTripSubmit: ContractSchema;
  zHrTripRef: ContractSchema;
  zHrSelfTripExpenseList: ContractSchema;
  zHrReceiptOcrAutofillInput: ContractSchema;
  zHrSelfTripExpenseDuplicateCheck: ContractSchema;
  zHrSelfTripExpenseSubmit: ContractSchema;
  zHrTripExpenseRef: ContractSchema;
  zHrSelfAdvanceList: ContractSchema;
  zHrSelfAdvancePreview: ContractSchema;
  zHrSelfAdvanceSummaryAsk: ContractSchema;
  zHrSelfAdvanceSubmit: ContractSchema;
  zHrAdvanceRef: ContractSchema;
}

const MOBILE_ROOT = join(import.meta.dirname, '..');
const REPO_ROOT = join(MOBILE_ROOT, '..', '..');

const TRIP_ID = '00000000-0000-4000-8000-000000009601';
const EXPENSE_ID = '00000000-0000-4000-8000-000000009602';
const ADVANCE_ID = '00000000-0000-4000-8000-000000009603';
const EMPLOYEE_ID = '00000000-0000-4000-8000-000000009604';
const SAMPLE_SHA256 = 'a'.repeat(64);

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

async function loadContract(): Promise<HrTripsAdvanceContractExports> {
  const url = resolvePackageEntry('packages/kernel-contract');
  return (await import(/* @vite-ignore */ url)) as HrTripsAdvanceContractExports;
}

function makeJpegBytes(totalSize = 32): Uint8Array {
  const buf = new Uint8Array(totalSize);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  for (let i = 3; i < totalSize; i += 1) {
    buf[i] = (i * 17 + 5) & 0xff;
  }
  return buf;
}

function makePdfBytes(): Uint8Array {
  return new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a]);
}

function makePngBytes(): Uint8Array {
  return new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
}

function makeWebpBytes(): Uint8Array {
  return new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
}

function makePreview(overrides: Partial<HrSelfAdvancePreviewResult> = {}): HrSelfAdvancePreviewResult {
  return {
    month: '2026-12',
    employeeId: EMPLOYEE_ID,
    baseWage: '20000000',
    payBasis: 'monthly',
    monthlySalaryBasis: '20000000',
    capPolicyPercent: '50',
    capMode: 'reject',
    statutoryMaxAmount: '10000000',
    earnedDays: '15',
    standardWorkingDays: '22',
    earnedSalaryEstimate: '13636364',
    activeUnOffsetBalance: '0',
    requestedAmount: '3000000',
    projectedTotalExposure: '3000000',
    remainingCapHeadroom: '7000000',
    exceedsStatutoryCap: false,
    exceedsEarnedWage: false,
    blockedByCap: false,
    payrollRunLocked: false,
    lockedInstallmentMonths: [],
    estimatedGross: '20000000',
    estimatedNetBeforeAdvance: '17500000',
    estimatedNetAfterFirstInstallment: '14500000',
    firstInstallmentAmount: '3000000',
    netBelowZero: false,
    installmentSchedule: [{ installmentNo: 1, month: '2026-12', amount: '3000000' }],
    ...overrides,
  };
}

describe('Pure-TS chunked RFC 4648 base64 encoder (Hermes-safe)', () => {
  it('matches standard RFC 4648 base64 across empty, padding, binary, and multi-chunk inputs', () => {
    expect(encodeBytesToBase64Chunked(new Uint8Array([]))).toBe('');
    expect(encodeBytesToBase64Chunked(new Uint8Array([0x4d]))).toBe('TQ==');
    expect(encodeBytesToBase64Chunked(new Uint8Array([0x4d, 0x61]))).toBe('TWE=');
    expect(encodeBytesToBase64Chunked(new Uint8Array([0x4d, 0x61, 0x6e]))).toBe('TWFu');

    const allBytes = new Uint8Array(256);
    for (let i = 0; i < 256; i += 1) allBytes[i] = i;
    expect(encodeBytesToBase64Chunked(allBytes, 15)).toBe(Buffer.from(allBytes).toString('base64'));
    expect(encodeBytesToBase64Chunked(allBytes, 16)).toBe(Buffer.from(allBytes).toString('base64'));

    const multiChunk = new Uint8Array(40_001);
    for (let i = 0; i < multiChunk.length; i += 1) multiChunk[i] = (i * 31) & 0xff;
    expect(encodeBytesToBase64Chunked(multiChunk)).toBe(Buffer.from(multiChunk).toString('base64'));
    expect(encodeBytesToBase64Chunked(new Uint8Array([0x4d, 0x61, 0x6e]), Number.NaN)).toBe('TWFu');
  });
});

describe('5 MiB receipt OCR validation, magic-byte sniffing, buffer zeroing, and manual fallback', () => {
  it('validates PDF, PNG, JPEG, and WebP magic bytes and enforces the strict 5 MiB limit', () => {
    expect(validateReceiptBytesForHrOcr({ bytes: makePdfBytes(), filename: 'bill.pdf' })).toEqual({
      ok: true,
      mimeType: 'application/pdf',
      filename: 'bill.pdf',
      sizeBytes: 9,
    });
    expect(validateReceiptBytesForHrOcr({ bytes: makePngBytes(), filename: 'scan.png' }).ok).toBe(true);
    expect(validateReceiptBytesForHrOcr({ bytes: makeJpegBytes(), filename: 'photo.jpg' }).ok).toBe(true);
    expect(validateReceiptBytesForHrOcr({ bytes: makeWebpBytes(), filename: 'img.webp' }).ok).toBe(true);

    expect(validateReceiptBytesForHrOcr({ bytes: new Uint8Array(0), filename: 'empty.jpg' })).toEqual({
      ok: false,
      reason: 'receipt-empty',
    });

    const plainText = new Uint8Array([0x3c, 0x68, 0x74, 0x6d, 0x6c, 0x3e]);
    expect(validateReceiptBytesForHrOcr({ bytes: plainText, filename: 'fake.pdf' })).toEqual({
      ok: false,
      reason: 'receipt-unsupported-type',
    });

    const oversized = new Uint8Array(HR_RECEIPT_OCR_MAX_BYTES + 1);
    oversized[0] = 0xff;
    oversized[1] = 0xd8;
    oversized[2] = 0xff;
    expect(validateReceiptBytesForHrOcr({ bytes: oversized, filename: 'huge.jpg' })).toEqual({
      ok: false,
      reason: 'receipt-too-large',
    });
  });

  it('zeroes receipt byte buffers in finally on success, RPC failure, and oversized rejection', async () => {
    const ocrAutofill = vi.fn().mockResolvedValue({
      available: true,
      reason: 'ok',
      receiptMeta: {
        filename: 'taxi.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 32,
        sha256: SAMPLE_SHA256,
      },
      draft: {
        format: 'jpeg',
        category: 'transport',
        vendorName: 'Grab',
        invoiceNumber: 'INV-1',
        expenseOn: '2026-12-16',
        amount: '150000',
        description: 'Airport ride',
        textDetected: true,
        extractedChars: 64,
        detectedFieldCount: 5,
        ai: { ok: true, reason: 'ok' },
        tainted: true,
        draftKind: 'proposal',
        autoSaved: false,
        autonomousDecision: 'none',
      },
      persistedRawImage: false,
      tainted: true,
      autoSaved: false,
    });
    const client = {
      hr: { self: { businessTripExpenses: { ocrAutofill } } },
    } as unknown as LudyClient;

    const bytesOk = makeJpegBytes(32);
    const expectedBase64 = Buffer.from(bytesOk).toString('base64');
    const blobPort: ReceiptBlobPort = {
      readBytes: vi.fn().mockResolvedValue(bytesOk),
    };

    const res = await runHrReceiptOcrAutofill(
      { client },
      {
        asset: {
          uri: 'file:///var/mobile/receipts/taxi.jpg',
          filename: '../taxi.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: 32,
        },
        tripRequestId: TRIP_ID,
        blobPort,
      },
    );

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.tainted).toBe(true);
      expect(res.value.autoSaved).toBe(false);
      expect(res.value.persistedRawImage).toBe(false);
    }
    expect(ocrAutofill).toHaveBeenCalledWith({
      tripRequestId: TRIP_ID,
      fileName: 'taxi.jpg',
      mimeType: 'image/jpeg',
      fileBase64: expectedBase64,
    });
    expect(bytesOk.every((b) => b === 0)).toBe(true);

    // Zeroing when RPC throws
    const bytesFail = makeJpegBytes(32);
    const failClient = {
      hr: {
        self: {
          businessTripExpenses: {
            ocrAutofill: vi.fn().mockRejectedValue({ code: 'RATE_LIMITED', status: 429 }),
          },
        },
      },
    } as unknown as LudyClient;
    const failed = await runHrReceiptOcrAutofill(
      { client: failClient },
      {
        asset: {
          uri: null,
          bytes: bytesFail,
          filename: 'taxi.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: 32,
        },
      },
    );
    expect(failed).toMatchObject({ ok: false, reason: 'rate-limited' });
    expect(bytesFail.every((b) => b === 0)).toBe(true);

    // Unsafe URI rejected before reading bytes
    const readSpy = vi.fn();
    const unsafe = await runHrReceiptOcrAutofill(
      { client },
      {
        asset: {
          uri: 'https://evil.example/ssrf.jpg',
          filename: 'ssrf.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: 128,
        },
        blobPort: { readBytes: readSpy },
      },
    );
    expect(unsafe).toEqual({ ok: false, reason: 'receipt-invalid-source' });
    expect(readSpy).not.toHaveBeenCalled();

    // Oversized asset rejected before reading bytes
    const huge = await runHrReceiptOcrAutofill(
      { client },
      {
        asset: {
          uri: 'file:///var/mobile/huge.jpg',
          filename: 'huge.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: HR_RECEIPT_OCR_MAX_BYTES + 1,
        },
        blobPort: { readBytes: readSpy },
      },
    );
    expect(huge).toEqual({ ok: false, reason: 'receipt-too-large' });
    expect(readSpy).not.toHaveBeenCalled();
  });

  it('degrades gracefully when camera/picker is unavailable, denied, cancelled, or throws, while manual submission works', async () => {
    const unavailablePort: ReceiptMediaPort = {
      isCameraAvailable: () => false,
      isLibraryAvailable: () => false,
      capturePhoto: vi.fn(),
      pickImage: vi.fn(),
    };
    expect(await pickReceiptForHrOcr(unavailablePort, 'camera')).toEqual({ status: 'unavailable' });
    expect(await pickReceiptForHrOcr(unavailablePort, 'library')).toEqual({ status: 'unavailable' });

    const deniedPort: ReceiptMediaPort = {
      isCameraAvailable: () => true,
      isLibraryAvailable: () => true,
      capturePhoto: vi.fn().mockResolvedValue({ status: 'permission-denied' }),
      pickImage: vi.fn().mockResolvedValue({ status: 'cancelled' }),
    };
    expect(await pickReceiptForHrOcr(deniedPort, 'camera')).toEqual({ status: 'permission-denied' });
    expect(await pickReceiptForHrOcr(deniedPort, 'library')).toEqual({ status: 'cancelled' });

    const throwingPort: ReceiptMediaPort = {
      isCameraAvailable: () => true,
      isLibraryAvailable: () => true,
      capturePhoto: vi.fn().mockRejectedValue(new Error('native crash')),
      pickImage: vi.fn().mockRejectedValue(new Error('picker crash')),
    };
    expect(await pickReceiptForHrOcr(throwingPort, 'camera')).toEqual({ status: 'error' });
    expect(await pickReceiptForHrOcr(throwingPort, 'library')).toEqual({ status: 'error' });

    // Manual expense submission works 100% with no receipt / OCR off
    const submitSpy = vi.fn().mockResolvedValue({
      expenseId: EXPENSE_ID,
      status: 'submitted',
    });
    const client = {
      hr: { self: { businessTripExpenses: { submit: submitSpy } } },
    } as unknown as LudyClient;
    const manual = await submitHrSelfTripExpense(
      { client },
      {
        tripRequestId: TRIP_ID,
        category: 'meal',
        expenseOn: '2026-12-16',
        amount: '250.000',
        vendorName: 'Pho Ha Noi',
        ocrSuggested: false,
        saveAsDraft: false,
      },
    );
    expect(manual).toEqual({
      ok: true,
      value: { expenseId: EXPENSE_ID, status: 'submitted' },
    });
    expect(submitSpy).toHaveBeenCalledWith({
      tripRequestId: TRIP_ID,
      category: 'meal',
      expenseOn: '2026-12-16',
      amount: '250000',
      vendorName: 'Pho Ha Noi',
      ocrSuggested: false,
      saveAsDraft: false,
    });
  });
});

describe('Biometric salary-advance gate, QueryClient purge, Art. 101 cap, and Ly fallback', () => {
  it('blocks salary advance RPCs while locked and purges ["hr", "salary-advance"] on hide/tab-leave/background/org-switch', async () => {
    const qc = new QueryClient();
    const listSpy = vi.fn().mockResolvedValue({
      employeeId: EMPLOYEE_ID,
      employeeName: 'Nguyen Van A',
      departmentId: null,
      items: [],
      l1Queue: [],
    });
    const previewSpy = vi.fn().mockResolvedValue(makePreview());
    const summarySpy = vi.fn();
    const submitSpy = vi.fn();
    const cancelSpy = vi.fn();
    const client = {
      hr: {
        self: {
          salaryAdvance: {
            list: listSpy,
            preview: previewSpy,
            summary: summarySpy,
            submit: submitSpy,
            cancel: cancelSpy,
          },
        },
      },
    } as unknown as LudyClient;

    const gate = createSalaryAdvanceGate({
      authenticate: vi.fn().mockResolvedValue(true),
      level: vi.fn().mockResolvedValue('biometric'),
      purgeQueries: () => purgeSalaryAdvanceQueries(qc),
    });

    const lockedDeps = {
      client,
      isGateUnlocked: () => gate.snapshot().status === 'unlocked',
    };
    expect(await loadHrSelfSalaryAdvances(lockedDeps)).toEqual({
      ok: false,
      reason: 'biometric-locked',
    });
    expect(await previewHrSelfSalaryAdvance(lockedDeps, { month: '2026-12', amount: '1000000' })).toEqual({
      ok: false,
      reason: 'biometric-locked',
    });
    expect(
      await summarizeHrSelfSalaryAdvance(lockedDeps, { month: '2026-12', amount: '1000000', lang: 'vi' }),
    ).toEqual({
      ok: false,
      reason: 'biometric-locked',
    });
    expect(
      await submitHrSelfSalaryAdvance(lockedDeps, {
        month: '2026-12',
        amount: '1000000',
        reason: 'Medical',
        installmentMonths: 1,
        advanceReasonKind: 'general',
      }),
    ).toEqual({ ok: false, reason: 'biometric-locked' });
    expect(await cancelHrSelfSalaryAdvance(lockedDeps, ADVANCE_ID)).toEqual({
      ok: false,
      reason: 'biometric-locked',
    });
    expect(listSpy).not.toHaveBeenCalled();
    expect(previewSpy).not.toHaveBeenCalled();

    // Unlock and populate sensitive salary-advance cache + unrelated trip cache
    const unlocked = await gate.unlock('https://ludy.vn:org-a:u1', 'Unlock');
    expect(unlocked).toEqual({ ok: true });
    qc.setQueryData(['hr', 'salary-advance', 'https://ludy.vn', 'org-a', 'u1', 'preview'], makePreview());
    qc.setQueryData(['hr', 'trips', 'https://ludy.vn', 'org-a', 'u1'], { items: [] });

    expect((await loadHrSelfSalaryAdvances(lockedDeps)).ok).toBe(true);
    expect((await previewHrSelfSalaryAdvance(lockedDeps, { month: '2026-12', amount: '3000000' })).ok).toBe(true);

    // Explicit Hide purges salary-advance queries without touching trips cache
    gate.lock('user-hide');
    expect(gate.snapshot().status).toBe('locked');
    expect(qc.getQueriesData({ queryKey: HR_SALARY_ADVANCE_QUERY_PREFIX })).toEqual([]);
    expect(qc.getQueryData(['hr', 'trips', 'https://ludy.vn', 'org-a', 'u1'])).toEqual({ items: [] });

    // Backgrounding, section/tab leave, and org-switch each lock and purge
    for (const transition of [
      () =>
        gate.syncContext({
          scopeKey: 'https://ludy.vn:org-a:u1',
          isActiveTab: true,
          isAppActive: false,
          isBackgrounded: true,
          isSessionActive: true,
        }),
      () =>
        gate.syncContext({
          scopeKey: 'https://ludy.vn:org-a:u1',
          isActiveTab: false,
          isAppActive: true,
          isBackgrounded: false,
          isSessionActive: true,
        }),
      () =>
        gate.syncContext({
          scopeKey: 'https://ludy.vn:org-b:u1',
          isActiveTab: true,
          isAppActive: true,
          isBackgrounded: false,
          isSessionActive: true,
        }),
    ]) {
      expect(await gate.unlock('https://ludy.vn:org-a:u1', 'Unlock')).toEqual({ ok: true });
      qc.setQueryData(['hr', 'salary-advance', 'https://ludy.vn', 'org-a', 'u1', 'list'], { items: [] });
      transition();
      expect(gate.snapshot().status).toBe('locked');
      expect(qc.getQueriesData({ queryKey: HR_SALARY_ADVANCE_QUERY_PREFIX })).toEqual([]);
    }
  });

  it('enforces Art. 101 cap blocking, payroll lock, and optional capOverrideNote in warn mode', () => {
    const validDraft = {
      month: '2026-12',
      amount: '3000000',
      reason: 'Family medical support',
      installmentMonths: 2,
      advanceReasonKind: 'general' as const,
      capOverrideNote: '',
    };

    expect(
      evaluateSalaryAdvanceSubmitGuard({
        gateUnlocked: true,
        isReadOnly: false,
        employeeEnded: false,
        preview: makePreview(),
        previewSyncPending: false,
        draft: validDraft,
      }),
    ).toMatchObject({
      canSubmit: true,
      showCapOverrideNote: false,
      blockedByCap: false,
      payrollRunLocked: false,
    });

    // Hard blocked when blockedByCap is true
    expect(
      evaluateSalaryAdvanceSubmitGuard({
        gateUnlocked: true,
        isReadOnly: false,
        employeeEnded: false,
        preview: makePreview({ exceedsStatutoryCap: true, blockedByCap: true, capMode: 'reject' }),
        previewSyncPending: false,
        draft: validDraft,
      }).canSubmit,
    ).toBe(false);

    // Hard blocked when payrollRunLocked is true
    expect(
      evaluateSalaryAdvanceSubmitGuard({
        gateUnlocked: true,
        isReadOnly: false,
        employeeEnded: false,
        preview: makePreview({ payrollRunLocked: true }),
        previewSyncPending: false,
        draft: validDraft,
      }).canSubmit,
    ).toBe(false);

    // Hard blocked when installment month is locked
    expect(
      evaluateSalaryAdvanceSubmitGuard({
        gateUnlocked: true,
        isReadOnly: false,
        employeeEnded: false,
        preview: makePreview({ lockedInstallmentMonths: ['2027-01'] }),
        previewSyncPending: false,
        draft: validDraft,
      }).canSubmit,
    ).toBe(false);

    // Warn mode allows submit and exposes capOverrideNote
    const warnEval = evaluateSalaryAdvanceSubmitGuard({
      gateUnlocked: true,
      isReadOnly: false,
      employeeEnded: false,
      preview: makePreview({ exceedsStatutoryCap: true, blockedByCap: false, capMode: 'warn' }),
      previewSyncPending: false,
      draft: { ...validDraft, capOverrideNote: 'Approved verbally by manager' },
    });
    expect(warnEval.canSubmit).toBe(true);
    expect(warnEval.showCapOverrideNote).toBe(true);

    // Rejects override note > 500 chars when warn-mode override is allowed, ignores when hidden
    expect(
      buildSelfAdvanceSubmitInput({
        ...validDraft,
        capOverrideNote: 'x'.repeat(HR_ADVANCE_CAP_OVERRIDE_MAX + 1),
      }),
    ).toEqual({ ok: false, reason: 'invalid-override-note' });
    expect(
      buildSelfAdvanceSubmitInput(
        {
          ...validDraft,
          capOverrideNote: 'x'.repeat(HR_ADVANCE_CAP_OVERRIDE_MAX + 1),
        },
        { allowCapOverrideNote: false },
      ).ok,
    ).toBe(true);
  });

  it('resets the advance and trip forms only from the submitted draft so the form matches the success notice', () => {
    const submittedAdvance = {
      month: '2027-02',
      amount: '4000000',
      reason: 'School fees',
      installmentMonths: 3,
      advanceReasonKind: 'civic_duty' as const,
      capOverrideNote: 'Manager agreed',
    };
    const snapshot = { ...submittedAdvance };
    expect(nextSalaryAdvanceFormAfterSubmit(submittedAdvance)).toEqual({
      month: '2027-02',
      amount: '',
      reason: '',
      installmentMonths: 3,
      advanceReasonKind: 'civic_duty',
      capOverrideNote: '',
    });
    expect(submittedAdvance).toEqual(snapshot);
    expect(
      nextSalaryAdvanceFormAfterSubmit({ ...submittedAdvance, capOverrideNote: null }).capOverrideNote,
    ).toBe('');

    const submittedTrip = {
      destination: 'Da Nang',
      purpose: 'Client visit',
      startOn: '2027-01-10',
      endOn: '2027-01-12',
      estimatedAllowance: '1500000',
    };
    const tripSnapshot = { ...submittedTrip };
    expect(nextBusinessTripFormAfterSubmit(submittedTrip)).toEqual({
      destination: '',
      purpose: '',
      startOn: '2027-01-10',
      endOn: '2027-01-12',
      estimatedAllowance: '0',
    });
    expect(submittedTrip).toEqual(tripSnapshot);
  });

  it('always falls back to deterministicSummary when Ly summary is null across all AI states', () => {
    const aiUsed: HrSelfAdvanceSummaryResult = {
      status: 'used',
      tainted: true,
      summary: 'Ly explanation of cap and net pay.',
      deterministicSummary: 'Deterministic fallback text.',
      highlights: ['Cap 50%', 'Remaining headroom 7,000,000 VND'],
    };
    expect(resolveSalaryAdvanceSummaryDisplay(aiUsed)).toEqual({
      text: 'Ly explanation of cap and net pay.',
      usedAi: true,
      status: 'used',
      highlights: ['Cap 50%', 'Remaining headroom 7,000,000 VND'],
      tainted: true,
    });

    for (const status of ['off', 'busy', 'budget', 'failed', 'locked', 'no_data'] as const) {
      const res: HrSelfAdvanceSummaryResult = {
        status,
        tainted: true,
        summary: null,
        deterministicSummary: `Deterministic (${status})`,
        highlights: ['Rule Art. 101'],
      };
      expect(resolveSalaryAdvanceSummaryDisplay(res)).toEqual({
        text: `Deterministic (${status})`,
        usedAi: false,
        status,
        highlights: ['Rule Art. 101'],
        tainted: true,
      });
    }
  });
});

describe('Decimal-string money parsing, RPC wrappers, and error mapping', () => {
  it('parses decimal-string VND amounts strictly by locale without float precision or 1000x ambiguity', () => {
    expect(normalizeNonNegativeMoneyInput('', true, 'vi')).toEqual({ ok: true, value: '0' });
    expect(normalizeNonNegativeMoneyInput('0', false, 'vi')).toEqual({ ok: true, value: '0' });
    expect(normalizePositiveMoneyInput('0', 'vi')).toEqual({ ok: false });
    // Vietnamese locale: '.' is strictly thousands grouping, ',' is strictly decimal
    expect(normalizePositiveMoneyInput('1.500.000', 'vi')).toEqual({ ok: true, value: '1500000' });
    expect(normalizePositiveMoneyInput('1.500', 'vi')).toEqual({ ok: true, value: '1500' });
    expect(normalizePositiveMoneyInput('1.500,50', 'vi')).toEqual({ ok: true, value: '1500.5' });
    expect(normalizePositiveMoneyInput('1.50', 'vi')).toEqual({ ok: false });
    expect(normalizePositiveMoneyInput('1500.000.000', 'vi')).toEqual({ ok: false });
    expect(normalizePositiveMoneyInput('00.500', 'vi')).toEqual({ ok: false });
    // English locale: ',' is strictly thousands grouping, '.' is strictly decimal
    expect(normalizePositiveMoneyInput('2,500,000.50', 'en')).toEqual({ ok: true, value: '2500000.5' });
    expect(normalizePositiveMoneyInput('999999999999.99', 'en')).toEqual({
      ok: true,
      value: '999999999999.99',
    });
    expect(normalizePositiveMoneyInput('1,50', 'en')).toEqual({ ok: false });
    expect(normalizePositiveMoneyInput('1.500', 'en')).toEqual({ ok: false });
    expect(normalizePositiveMoneyInput('1000000000000', 'en')).toEqual({ ok: false });
    expect(normalizePositiveMoneyInput('-1000', 'vi')).toEqual({ ok: false });
  });

  it('wraps trips, duplicate check, draft submit, cancel, and error codes cleanly', async () => {
    const client = {
      hr: {
        self: {
          businessTrips: {
            list: vi.fn().mockResolvedValue({ employeeId: EMPLOYEE_ID, employeeName: 'A', departmentId: null, items: [], l1Queue: [] }),
            submit: vi.fn().mockResolvedValue({ requestId: TRIP_ID, status: 'pending_l1' }),
            cancel: vi.fn().mockResolvedValue({ requestId: TRIP_ID, status: 'cancelled' }),
          },
          businessTripExpenses: {
            list: vi.fn().mockResolvedValue({
              employeeId: EMPLOYEE_ID,
              employeeName: 'A',
              approvedTrips: [],
              items: [],
              totals: { draftTotal: '0', submittedTotal: '0', approvedTotal: '0', rejectedTotal: '0' },
              lockedMonths: [],
            }),
            checkDuplicate: vi.fn().mockResolvedValue({
              duplicateWarning: true,
              duplicateMatchCount: 1,
              duplicateReasons: ['invoice_tuple'],
            }),
            submitDraft: vi.fn().mockResolvedValue({ expenseId: EXPENSE_ID, status: 'submitted' }),
            cancel: vi.fn().mockResolvedValue({ expenseId: EXPENSE_ID, status: 'cancelled' }),
          },
        },
      },
    } as unknown as LudyClient;

    expect((await loadHrSelfBusinessTrips({ client })).ok).toBe(true);
    expect(
      (
        await submitHrSelfBusinessTrip(
          { client },
          {
            destination: 'Da Nang',
            purpose: 'Client deployment',
            startOn: '2026-12-20',
            endOn: '2026-12-22',
            estimatedAllowance: '2.000.000',
          },
        )
      ).ok,
    ).toBe(true);
    expect((await cancelHrSelfBusinessTrip({ client }, TRIP_ID)).ok).toBe(true);
    expect((await loadHrSelfTripExpenses({ client })).ok).toBe(true);

    const dup = await checkHrTripExpenseDuplicate(
      { client },
      { expenseOn: '2026-12-20', amount: '350.000', invoiceNumber: 'HD-100', receiptSha256: SAMPLE_SHA256 },
    );
    expect(dup).toEqual({
      ok: true,
      value: {
        duplicateWarning: true,
        duplicateMatchCount: 1,
        duplicateReasons: ['invoice_tuple'],
      },
    });
    expect((await submitHrSelfTripExpenseDraft({ client }, EXPENSE_ID)).ok).toBe(true);
    expect((await cancelHrSelfTripExpense({ client }, EXPENSE_ID)).ok).toBe(true);

    expect(
      buildExpenseDuplicateTupleKey({
        expenseOn: '2026-12-20',
        amount: '350.000',
        invoiceNumber: ' HD-100 ',
        receiptSha256: SAMPLE_SHA256,
      }),
    ).toBe(`2026-12-20|350000|hd-100|${SAMPLE_SHA256}`);

    expect(classifyTripsAdvanceError({ code: 'HR_SALARY_ADVANCE_CAP_EXCEEDED', status: 422 }).reason).toBe('cap-exceeded');
    expect(classifyTripsAdvanceError({ code: 'HR_BUSINESS_TRIP_NOT_APPROVED', status: 409 }).reason).toBe('trip-not-approved');
    expect(classifyTripsAdvanceError({ code: 'HR_RECEIPT_OCR_TOO_LARGE', status: 413 }).reason).toBe('receipt-too-large');
    expect(tripsAdvanceFailureMessageKey('cap-exceeded')).toBe('hr.tripsAdvance.error.capExceeded');
    expect(tripsAdvanceFailureMessageKey('biometric-locked')).toBe('hr.tripsAdvance.advance.gateLockedPlaceholder');
  });
});

describe('Security hygiene, i18n parity, and @ludy/kernel-contract Zod sync', () => {
  it('enforces package boundaries, memory-only hygiene, zero Buffer/console/UUID/chatbot copy, and i18n parity', () => {
    const srcFiles = [
      'src/screens/hr/trips-advance-model.ts',
      'src/screens/hr/trips-advance-actions.ts',
      'src/screens/hr/HrTripsAdvanceView.tsx',
      'src/screens/hr/i18n-trips-advance.ts',
      'src/screens/hr/HrWorkspaceScreen.tsx',
    ];
    const codeOf = (text: string): string =>
      text
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .split('\n')
        .filter((line) => !line.trim().startsWith('//'))
        .join('\n');

    for (const rel of srcFiles) {
      const text = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      const code = codeOf(text);
      expect(text.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), rel).toBe(true);
      expect(text, rel).not.toMatch(/[—–]/);
      expect(text, rel).not.toMatch(/assistant|trợ lý|chatbot|Hỏi Ly/i);
      expect(text, rel).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
      expect(text, rel).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
      expect(code, rel).not.toMatch(/@ludy\/kernel-contract|@ludy\/l10n-vn/);
      expect(code, rel).not.toMatch(/\bBuffer\b/);
      expect(code, rel).not.toMatch(
        /SecureStore|expo-secure-store|AsyncStorage|localStorage|sessionStorage|expo-sqlite|MMKV|expo-file-system|WebView|Linking\.openURL/,
      );
    }

    const viewSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrTripsAdvanceView.tsx'),
      'utf8',
    );
    expect(viewSrc).toContain('createSalaryAdvanceGate');
    expect(viewSrc).toContain('purgeSalaryAdvanceQueries');
    expect(viewSrc).toContain('AppState.addEventListener');
    expect(viewSrc).toContain('session.subscribe');
    expect(viewSrc).toContain('gcTime: 0');
    expect(viewSrc).toContain('enabled: advanceGateUnlocked');

    // Trip and advance inputs are locked while their submit is in flight, and the success
    // reset derives every field from the submitted snapshot (review threads on #9627).
    expect(viewSrc.match(/editable=\{!tripBusy\}/g)?.length).toBe(5);
    expect(viewSrc.match(/editable=\{!advanceBusy\}/g)?.length).toBe(3);
    expect(viewSrc.match(/disabled=\{advanceBusy\b/g)?.length).toBe(6);
    expect(viewSrc).toContain('nextBusinessTripFormAfterSubmit(submittedTrip)');
    expect(viewSrc).toContain('nextSalaryAdvanceFormAfterSubmit(submittedAdvance)');

    const workspaceSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrWorkspaceScreen.tsx'),
      'utf8',
    );
    expect(workspaceSrc).toContain("'trips-advance'");
    expect(workspaceSrc).toContain('HrTripsAdvanceView');
    expect(workspaceSrc).toContain('purgeSalaryAdvanceQueries(qc)');
    expect(workspaceSrc).toContain("['hr', 'trips', serverUrl, orgSlug]");
    expect(workspaceSrc).toContain("['hr', 'trip-expenses', serverUrl, orgSlug]");

    // Required Vietnamese banners and i18n parity
    const tVi = createTranslator('vi');
    expect(tVi('hr.tripsAdvance.expenses.ocrBannerTitle')).toBe(
      'Bản nháp từ Ly (chưa lưu, kiểm tra trước khi gửi)',
    );
    expect(tVi('hr.tripsAdvance.advance.lyHeading')).toBe('Ly giải thích hạn mức và khấu trừ');

    const viMap = HR_TRIPS_ADVANCE_MESSAGES.vi;
    const enMap = HR_TRIPS_ADVANCE_MESSAGES.en;
    expect(Object.keys(viMap).sort()).toEqual(Object.keys(enMap).sort());
    for (const [key, viVal] of Object.entries(viMap)) {
      const enVal = enMap[key as keyof typeof viMap];
      expect(viVal.trim(), `vi.${key}`).not.toBe('');
      expect(enVal.trim(), `en.${key}`).not.toBe('');
      expect(viVal.match(/\{\w+\}/g)?.sort() ?? [], `vi.${key}`).toEqual(
        enVal.match(/\{\w+\}/g)?.sort() ?? [],
      );
    }
  });

  it('validates all built RPC inputs directly against @ludy/kernel-contract Zod schemas', async () => {
    const contract = await loadContract();

    expect(contract.zHrSelfTripList.safeParse(buildSelfTripsListInput({ limit: 50 })).success).toBe(true);
    const tripBuilt = buildSelfTripSubmitInput({
      destination: 'Da Nang',
      purpose: 'Annual customer workshop',
      startOn: '2026-12-20',
      endOn: '2026-12-22',
      estimatedAllowance: '1.500.000',
    });
    expect(tripBuilt.ok).toBe(true);
    if (tripBuilt.ok) {
      expect(contract.zHrSelfTripSubmit.safeParse(tripBuilt.payload).success).toBe(true);
    }
    expect(
      buildSelfTripSubmitInput({
        destination: 'Da Nang',
        purpose: 'Invalid dates',
        startOn: '2026-12-22',
        endOn: '2026-12-20',
        estimatedAllowance: '0',
      }),
    ).toEqual({ ok: false, reason: 'end-before-start' });
    expect(contract.zHrTripRef.safeParse(buildTripCancelInput(TRIP_ID)).success).toBe(true);

    expect(
      contract.zHrSelfTripExpenseList.safeParse(buildSelfTripExpensesListInput({ tripRequestId: TRIP_ID })).success,
    ).toBe(true);
    expect(
      contract.zHrReceiptOcrAutofillInput.safeParse({
        tripRequestId: TRIP_ID,
        fileName: 'receipt.jpg',
        mimeType: 'image/jpeg',
        fileBase64: encodeBytesToBase64Chunked(makeJpegBytes(32)),
      }).success,
    ).toBe(true);

    const dupBuilt = buildTripExpenseDuplicateCheckInput({
      expenseOn: '2026-12-21',
      amount: '450.000',
      invoiceNumber: 'INV-2026-01',
      receiptSha256: SAMPLE_SHA256,
    });
    expect(dupBuilt.ok).toBe(true);
    if (dupBuilt.ok) {
      expect(contract.zHrSelfTripExpenseDuplicateCheck.safeParse(dupBuilt.payload).success).toBe(true);
    }

    const expenseBuilt = buildSelfTripExpenseSubmitInput({
      tripRequestId: TRIP_ID,
      category: 'lodging',
      expenseOn: '2026-12-21',
      amount: '1.250.000',
      vendorName: 'Hotel Da Nang',
      invoiceNumber: 'INV-2026-01',
      description: '2 nights lodging',
      receipt: {
        filename: 'hotel.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 1024,
        sha256: SAMPLE_SHA256,
      },
      ocrSuggested: true,
      saveAsDraft: false,
    });
    expect(expenseBuilt.ok).toBe(true);
    if (expenseBuilt.ok) {
      expect(contract.zHrSelfTripExpenseSubmit.safeParse(expenseBuilt.payload).success).toBe(true);
    }
    expect(contract.zHrTripExpenseRef.safeParse(buildTripExpenseRefInput(EXPENSE_ID)).success).toBe(true);

    expect(contract.zHrSelfAdvanceList.safeParse(buildSelfAdvanceListInput({ month: '2026-12' })).success).toBe(true);
    const previewBuilt = buildSelfAdvancePreviewInput({
      month: '2026-12',
      amount: '3.000.000',
      installmentMonths: 3,
      advanceReasonKind: 'general',
    });
    expect(previewBuilt.ok).toBe(true);
    if (previewBuilt.ok) {
      expect(contract.zHrSelfAdvancePreview.safeParse(previewBuilt.payload).success).toBe(true);
    }

    const summaryBuilt = buildSelfAdvanceSummaryInput({
      month: '2026-12',
      amount: '3.000.000',
      installmentMonths: 3,
      advanceReasonKind: 'civic_duty',
      lang: 'vi',
    });
    expect(summaryBuilt.ok).toBe(true);
    if (summaryBuilt.ok) {
      expect(contract.zHrSelfAdvanceSummaryAsk.safeParse(summaryBuilt.payload).success).toBe(true);
    }

    const advanceBuilt = buildSelfAdvanceSubmitInput({
      month: '2026-12',
      amount: '3.000.000',
      reason: 'Emergency medical cost',
      installmentMonths: 3,
      advanceReasonKind: 'general',
      capOverrideNote: 'Manager approved exception',
    });
    expect(advanceBuilt.ok).toBe(true);
    if (advanceBuilt.ok) {
      expect(contract.zHrSelfAdvanceSubmit.safeParse(advanceBuilt.payload).success).toBe(true);
    }
    expect(contract.zHrAdvanceRef.safeParse(buildAdvanceCancelInput(ADVANCE_ID)).success).toBe(true);
  });
});
