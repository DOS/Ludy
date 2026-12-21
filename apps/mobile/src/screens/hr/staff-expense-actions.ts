// SPDX-License-Identifier: AGPL-3.0-only
// Typed @ludy/client RPC actions for Stage 39B Non-Trip Staff Daily Expenses:
// memory-only 5 MiB Ly Receipt OCR (zeroed buffers, zero disk writes), duplicate checks,
// draft/submit/cancel, branch-manager & owner approval, Ly risk brief, and owner-only settlement (issue #10653).

import type { LudyClient } from '@ludy/client';
import {
  deviceReceiptBlobPort,
  isSafeLocalReceiptUri,
  type CapturedReceiptAsset,
  type PickReceiptResult,
  type ReceiptBlobPort,
  type ReceiptMediaPort,
} from '../../platform/media.ts';
import type { Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  buildSelfStaffExpenseDuplicateCheckInput,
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
  HR_STAFF_EXPENSE_RECEIPT_MAX_BYTES,
  wipeReceiptBytesBuffer,
  type HrSelfStaffExpenseDuplicateCheckResult,
  type HrSelfStaffExpenseListResult,
  type HrStaffExpenseActionResult,
  type HrStaffExpenseBriefResult,
  type HrStaffExpenseCategory,
  type HrStaffExpenseListResult,
  type HrStaffExpenseOcrAutofillResult,
  type HrStaffExpenseReceiptMeta,
  type HrStaffExpenseSettlePayrollResult,
  type HrStaffExpenseSettleVoucherResult,
  type HrStaffExpenseStatus,
  type HrStaffExpenseVoucherType,
  type StaffExpenseDraft,
  type StaffExpenseFailureReason,
} from './staff-expense-model.ts';
import {
  encodeBytesToBase64Chunked,
  validateReceiptBytesForHrOcr,
} from './trips-advance-model.ts';

export interface HrStaffExpenseActionDeps {
  client: LudyClient;
  isOffline?: boolean;
  onKernelError?: (error: unknown) => void;
}

export type HrStaffExpenseOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      reason: StaffExpenseFailureReason;
      code?: string | null;
      status?: number | null;
      message?: string;
    };

function mapError<T>(
  error: unknown,
  onKernelError?: (error: unknown) => void,
): HrStaffExpenseOutcome<T> {
  const classified = classifyStaffExpenseError(error);
  if (classified.reason === 'kernel-step-up' || classified.reason === 'auth') {
    onKernelError?.(error);
  }
  return {
    ok: false,
    reason: classified.reason,
    code: classified.code,
    status: classified.status,
    message: classified.message,
  };
}

export async function pickReceiptForStaffExpense(
  mediaPort: ReceiptMediaPort,
  source: 'camera' | 'library',
): Promise<PickReceiptResult> {
  try {
    if (source === 'camera') {
      if (!mediaPort.isCameraAvailable()) return { status: 'unavailable' };
      return await mediaPort.capturePhoto();
    }
    if (!mediaPort.isLibraryAvailable()) return { status: 'unavailable' };
    return await mediaPort.pickImage();
  } catch {
    return { status: 'error' };
  }
}

/**
 * Memory-only 5 MiB receipt OCR bridge for staff daily expenses:
 * validates safe local URI, enforces strict 5 MiB cap and PDF/PNG/JPEG/WebP magic bytes,
 * encodes via pure-TS chunked RFC 4648 base64 (Hermes-safe), immediately zeroes raw bytes
 * after encoding and in `finally`, and never persists raw bytes or base64 locally.
 */
export async function runHrStaffExpenseOcrAutofill(
  deps: HrStaffExpenseActionDeps,
  params: {
    asset: CapturedReceiptAsset;
    blobPort?: ReceiptBlobPort;
    onBytesAcquired?: (bytes: Uint8Array | null) => void;
  },
): Promise<HrStaffExpenseOutcome<HrStaffExpenseOcrAutofillResult>> {
  let bytes: Uint8Array | null = params.asset.bytes ?? null;
  if (bytes) {
    params.onBytesAcquired?.(bytes);
  }
  try {
    if (deps.isOffline) {
      return { ok: false, reason: 'offline' };
    }

    const trimmedUri = typeof params.asset.uri === 'string' ? params.asset.uri.trim() : '';
    const rawUri = trimmedUri.length > 0 ? trimmedUri : null;
    if (!bytes && (rawUri === null || !isSafeLocalReceiptUri(rawUri))) {
      return { ok: false, reason: 'receipt-invalid-source' };
    }
    if (rawUri !== null && !isSafeLocalReceiptUri(rawUri)) {
      return { ok: false, reason: 'receipt-invalid-source' };
    }

    const declaredSize = bytes ? bytes.byteLength : params.asset.sizeBytes;
    if (!Number.isFinite(declaredSize) || declaredSize <= 0) {
      return { ok: false, reason: 'receipt-empty' };
    }
    if (declaredSize > HR_STAFF_EXPENSE_RECEIPT_MAX_BYTES) {
      return { ok: false, reason: 'receipt-too-large' };
    }

    if (!bytes) {
      if (!rawUri) {
        return { ok: false, reason: 'receipt-invalid-source' };
      }
      const blobPort = params.blobPort ?? deviceReceiptBlobPort;
      try {
        bytes = await blobPort.readBytes(rawUri);
        params.onBytesAcquired?.(bytes);
      } catch {
        return { ok: false, reason: 'receipt-read-failed' };
      }
    }

    const validated = validateReceiptBytesForHrOcr({
      bytes,
      filename: params.asset.filename,
    });
    if (!validated.ok) {
      return { ok: false, reason: validated.reason };
    }

    const fileBase64 = encodeBytesToBase64Chunked(bytes);
    wipeReceiptBytesBuffer(bytes);

    const value = await deps.client.hr.self.staffExpense.ocrAutofill({
      fileName: validated.filename,
      mimeType: validated.mimeType,
      fileBase64,
    });
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  } finally {
    wipeReceiptBytesBuffer(bytes);
    params.onBytesAcquired?.(null);
  }
}

export async function loadHrSelfStaffExpenses(
  deps: HrStaffExpenseActionDeps,
  input?: {
    status?: HrStaffExpenseStatus;
    category?: HrStaffExpenseCategory;
    workLocationId?: string | null;
    limit?: number;
  },
): Promise<HrStaffExpenseOutcome<HrSelfStaffExpenseListResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.self.staffExpense.list(
      buildSelfStaffExpenseListInput(input),
    );
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function checkHrStaffExpenseDuplicate(
  deps: HrStaffExpenseActionDeps,
  params: {
    expenseOn: string;
    amount: string;
    vendorName?: string | null;
    invoiceNumber?: string | null;
    receiptSha256?: string | null;
    excludeClaimId?: string | null;
    locale?: Locale;
  },
): Promise<HrStaffExpenseOutcome<HrSelfStaffExpenseDuplicateCheckResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildSelfStaffExpenseDuplicateCheckInput(params);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.self.staffExpense.checkDuplicate(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function submitHrSelfStaffExpense(
  deps: HrStaffExpenseActionDeps,
  draft: StaffExpenseDraft,
  locale: Locale = 'vi',
): Promise<HrStaffExpenseOutcome<HrStaffExpenseActionResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildSelfStaffExpenseSubmitInput(draft, locale);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.self.staffExpense.submit(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function updateHrSelfStaffExpenseDraft(
  deps: HrStaffExpenseActionDeps,
  params: {
    claimId: string;
    category: HrStaffExpenseCategory;
    expenseOn: string;
    amount: string;
    workLocationId?: string | null;
    vendorName?: string | null;
    invoiceNumber?: string | null;
    hasVatInvoice: boolean;
    description?: string | null;
    receipt?: HrStaffExpenseReceiptMeta | null;
    ocrSuggested?: boolean;
  },
  locale: Locale = 'vi',
): Promise<HrStaffExpenseOutcome<HrStaffExpenseActionResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildSelfStaffExpenseUpdateDraftInput(params, locale);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.self.staffExpense.updateDraft(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function submitHrSelfStaffExpenseDraft(
  deps: HrStaffExpenseActionDeps,
  claimId: string,
): Promise<HrStaffExpenseOutcome<HrStaffExpenseActionResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const cleanId = claimId.trim();
  if (!cleanId) return { ok: false, reason: 'not-found' };
  try {
    const value = await deps.client.hr.self.staffExpense.submitDraft(
      buildStaffExpenseRefInput(cleanId),
    );
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function cancelHrSelfStaffExpense(
  deps: HrStaffExpenseActionDeps,
  claimId: string,
): Promise<HrStaffExpenseOutcome<HrStaffExpenseActionResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const cleanId = claimId.trim();
  if (!cleanId) return { ok: false, reason: 'not-found' };
  try {
    const value = await deps.client.hr.self.staffExpense.cancel(
      buildStaffExpenseRefInput(cleanId),
    );
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

// Branch-Manager & Owner Approval Queue Actions (strictly zero salary or payroll-cost queries)

export async function loadHrStaffExpensesForApproval(
  deps: HrStaffExpenseActionDeps,
  input?: {
    legalEntityId?: string | null;
    workLocationId?: string | null;
    category?: HrStaffExpenseCategory;
    status?: HrStaffExpenseStatus;
    month?: string | null;
    limit?: number;
  },
): Promise<HrStaffExpenseOutcome<HrStaffExpenseListResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.staffExpense.list(
      buildStaffExpenseApprovalListInput(input),
    );
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function approveHrStaffExpense(
  deps: HrStaffExpenseActionDeps,
  claimId: string,
  note?: string | null,
): Promise<HrStaffExpenseOutcome<HrStaffExpenseActionResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildStaffExpenseDecisionInput(claimId, note);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.staffExpense.approve(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function rejectHrStaffExpense(
  deps: HrStaffExpenseActionDeps,
  claimId: string,
  note?: string | null,
): Promise<HrStaffExpenseOutcome<HrStaffExpenseActionResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildStaffExpenseDecisionInput(claimId, note);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.staffExpense.reject(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function requestHrStaffExpenseBrief(
  deps: HrStaffExpenseActionDeps,
  params: {
    legalEntityId?: string | null;
    workLocationId?: string | null;
    month?: string | null;
    lang: Locale;
  },
): Promise<HrStaffExpenseOutcome<HrStaffExpenseBriefResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.staffExpense.brief(buildStaffExpenseBriefInput(params));
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

// Owner/Admin-only single-shot payout settlement (strictly refuses member/viewer with 0 RPC calls)

export async function settleHrStaffExpenseViaPayroll(
  deps: HrStaffExpenseActionDeps,
  params: { claimId: string; settlementMonth?: string | null },
  role: OrgRole,
): Promise<HrStaffExpenseOutcome<HrStaffExpenseSettlePayrollResult>> {
  if (!canOwnerSettleStaffExpense(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildStaffExpenseSettlePayrollInput(params.claimId, params.settlementMonth);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.staffExpense.settlePayroll(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function settleHrStaffExpenseViaVoucher(
  deps: HrStaffExpenseActionDeps,
  params: { claimId: string; voucherType?: HrStaffExpenseVoucherType },
  role: OrgRole,
): Promise<HrStaffExpenseOutcome<HrStaffExpenseSettleVoucherResult>> {
  if (!canOwnerSettleStaffExpense(role)) {
    return { ok: false, reason: 'forbidden' };
  }
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildStaffExpenseSettleVoucherInput(params.claimId, params.voucherType);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.staffExpense.settleVoucher(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}
