// SPDX-License-Identifier: AGPL-3.0-only
// Typed @ludy/client RPC actions for mobile HR Business Trips, memory-only 5 MiB Ly Receipt OCR
// & duplicate-checked trip expenses, and biometric-gated Salary Advance (issue #9619).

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
import {
  buildAdvanceCancelInput,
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
  encodeBytesToBase64Chunked,
  HR_RECEIPT_OCR_MAX_BYTES,
  validateReceiptBytesForHrOcr,
  type BusinessTripDraft,
  type HrAdvanceActionResult,
  type HrBusinessTripStatus,
  type HrReceiptOcrAutofillResult,
  type HrSalaryAdvanceReasonKind,
  type HrSalaryAdvanceStatus,
  type HrSelfAdvanceListResult,
  type HrSelfAdvancePreviewResult,
  type HrSelfAdvanceSubmitResult,
  type HrSelfAdvanceSummaryResult,
  type HrSelfTripExpenseDuplicateCheckResult,
  type HrSelfTripExpenseListResult,
  type HrSelfTripListResult,
  type HrSelfTripSubmitResult,
  type HrTripActionResult,
  type HrTripExpenseActionResult,
  type HrTripExpenseStatus,
  type SalaryAdvanceDraft,
  type TripExpenseDraft,
  type TripsAdvanceFailureReason,
} from './trips-advance-model.ts';

export interface HrTripsActionDeps {
  client: LudyClient;
  isOffline?: boolean;
  onKernelError?: (error: unknown) => void;
}

export interface HrSalaryAdvanceActionDeps extends HrTripsActionDeps {
  isGateUnlocked?: () => boolean;
}

export type HrTripsAdvanceOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      reason: TripsAdvanceFailureReason;
      code?: string | null;
      status?: number | null;
      message?: string;
    };

function mapError<T>(
  error: unknown,
  onKernelError?: (error: unknown) => void,
): HrTripsAdvanceOutcome<T> {
  const classified = classifyTripsAdvanceError(error);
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

function guardSalaryAdvance<T>(
  deps: HrSalaryAdvanceActionDeps,
): HrTripsAdvanceOutcome<T> | null {
  if (deps.isGateUnlocked && !deps.isGateUnlocked()) {
    return { ok: false, reason: 'biometric-locked' };
  }
  if (deps.isOffline) {
    return { ok: false, reason: 'offline' };
  }
  return null;
}

// 1. Business Trips

export async function loadHrSelfBusinessTrips(
  deps: HrTripsActionDeps,
  input?: { status?: HrBusinessTripStatus; limit?: number },
): Promise<HrTripsAdvanceOutcome<HrSelfTripListResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.self.businessTrips.list(buildSelfTripsListInput(input));
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function submitHrSelfBusinessTrip(
  deps: HrTripsActionDeps,
  draft: BusinessTripDraft,
  locale?: Locale,
): Promise<HrTripsAdvanceOutcome<HrSelfTripSubmitResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildSelfTripSubmitInput(draft, locale);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.self.businessTrips.submit(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function cancelHrSelfBusinessTrip(
  deps: HrTripsActionDeps,
  requestId: string,
): Promise<HrTripsAdvanceOutcome<HrTripActionResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const cleanId = requestId.trim();
  if (!cleanId) return { ok: false, reason: 'not-found' };
  try {
    const value = await deps.client.hr.self.businessTrips.cancel(buildTripCancelInput(cleanId));
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

// 2. Business Trip Expenses & Memory-Only 5 MiB Ly Receipt OCR

export async function pickReceiptForHrOcr(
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
 * Memory-only receipt OCR bridge: verifies safe local URI, enforces strict 5 MiB cap and PDF/PNG/JPEG/WebP magic bytes,
 * encodes via pure-TS chunked RFC 4648 base64 (Hermes-safe, zero Node globals), zeroes raw bytes in `finally`,
 * and never persists raw bytes or base64 locally.
 */
export async function runHrReceiptOcrAutofill(
  deps: HrTripsActionDeps,
  params: {
    asset: CapturedReceiptAsset;
    tripRequestId?: string | null;
    blobPort?: ReceiptBlobPort;
  },
): Promise<HrTripsAdvanceOutcome<HrReceiptOcrAutofillResult>> {
  let bytes: Uint8Array | null = params.asset.bytes ?? null;
  try {
    if (deps.isOffline) {
      return { ok: false, reason: 'offline' };
    }

    const rawUri = params.asset.uri ? params.asset.uri.trim() : null;
    if (!bytes && !isSafeLocalReceiptUri(rawUri)) {
      return { ok: false, reason: 'receipt-invalid-source' };
    }
    if (rawUri !== null && !isSafeLocalReceiptUri(rawUri)) {
      return { ok: false, reason: 'receipt-invalid-source' };
    }

    const declaredSize = bytes ? bytes.byteLength : params.asset.sizeBytes;
    if (!Number.isFinite(declaredSize) || declaredSize <= 0) {
      return { ok: false, reason: 'receipt-empty' };
    }
    if (declaredSize > HR_RECEIPT_OCR_MAX_BYTES) {
      return { ok: false, reason: 'receipt-too-large' };
    }

    if (!bytes) {
      if (!rawUri) {
        return { ok: false, reason: 'receipt-invalid-source' };
      }
      const blobPort = params.blobPort ?? deviceReceiptBlobPort;
      try {
        bytes = await blobPort.readBytes(rawUri);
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
    bytes.fill(0);

    const cleanTripId = params.tripRequestId?.trim();
    const value = await deps.client.hr.self.businessTripExpenses.ocrAutofill({
      ...(cleanTripId ? { tripRequestId: cleanTripId } : {}),
      fileName: validated.filename,
      mimeType: validated.mimeType,
      fileBase64,
    });
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  } finally {
    bytes?.fill(0);
  }
}

export async function loadHrSelfTripExpenses(
  deps: HrTripsActionDeps,
  input?: { tripRequestId?: string | null; status?: HrTripExpenseStatus; limit?: number },
): Promise<HrTripsAdvanceOutcome<HrSelfTripExpenseListResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.self.businessTripExpenses.list(
      buildSelfTripExpensesListInput(input),
    );
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function checkHrTripExpenseDuplicate(
  deps: HrTripsActionDeps,
  params: {
    expenseOn: string;
    amount: string;
    invoiceNumber?: string | null;
    receiptSha256?: string | null;
    locale?: Locale;
  },
): Promise<HrTripsAdvanceOutcome<HrSelfTripExpenseDuplicateCheckResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildTripExpenseDuplicateCheckInput(params);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.self.businessTripExpenses.checkDuplicate(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function submitHrSelfTripExpense(
  deps: HrTripsActionDeps,
  draft: TripExpenseDraft,
  locale?: Locale,
): Promise<HrTripsAdvanceOutcome<HrTripExpenseActionResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildSelfTripExpenseSubmitInput(draft, locale);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.self.businessTripExpenses.submit(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function submitHrSelfTripExpenseDraft(
  deps: HrTripsActionDeps,
  expenseId: string,
): Promise<HrTripsAdvanceOutcome<HrTripExpenseActionResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const cleanId = expenseId.trim();
  if (!cleanId) return { ok: false, reason: 'not-found' };
  try {
    const value = await deps.client.hr.self.businessTripExpenses.submitDraft(
      buildTripExpenseRefInput(cleanId),
    );
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function cancelHrSelfTripExpense(
  deps: HrTripsActionDeps,
  expenseId: string,
): Promise<HrTripsAdvanceOutcome<HrTripExpenseActionResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const cleanId = expenseId.trim();
  if (!cleanId) return { ok: false, reason: 'not-found' };
  try {
    const value = await deps.client.hr.self.businessTripExpenses.cancel(
      buildTripExpenseRefInput(cleanId),
    );
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

// 3. Biometric-Gated Salary Advance (Labor Code Art. 101)

export async function loadHrSelfSalaryAdvances(
  deps: HrSalaryAdvanceActionDeps,
  input?: { status?: HrSalaryAdvanceStatus; month?: string | null; limit?: number },
): Promise<HrTripsAdvanceOutcome<HrSelfAdvanceListResult>> {
  const blocked = guardSalaryAdvance<HrSelfAdvanceListResult>(deps);
  if (blocked) return blocked;
  try {
    const value = await deps.client.hr.self.salaryAdvance.list(buildSelfAdvanceListInput(input));
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function previewHrSelfSalaryAdvance(
  deps: HrSalaryAdvanceActionDeps,
  params: {
    month: string;
    amount?: string | null;
    installmentMonths?: number;
    advanceReasonKind?: HrSalaryAdvanceReasonKind;
    locale?: Locale;
  },
): Promise<HrTripsAdvanceOutcome<HrSelfAdvancePreviewResult>> {
  const blocked = guardSalaryAdvance<HrSelfAdvancePreviewResult>(deps);
  if (blocked) return blocked;
  const built = buildSelfAdvancePreviewInput(params);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.self.salaryAdvance.preview(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function summarizeHrSelfSalaryAdvance(
  deps: HrSalaryAdvanceActionDeps,
  params: {
    month: string;
    amount?: string | null;
    installmentMonths?: number;
    advanceReasonKind?: HrSalaryAdvanceReasonKind;
    lang: Locale;
  },
): Promise<HrTripsAdvanceOutcome<HrSelfAdvanceSummaryResult>> {
  const blocked = guardSalaryAdvance<HrSelfAdvanceSummaryResult>(deps);
  if (blocked) return blocked;
  const built = buildSelfAdvanceSummaryInput(params);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.self.salaryAdvance.summary(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function submitHrSelfSalaryAdvance(
  deps: HrSalaryAdvanceActionDeps,
  draft: SalaryAdvanceDraft,
  options?: { allowCapOverrideNote?: boolean; locale?: Locale },
): Promise<HrTripsAdvanceOutcome<HrSelfAdvanceSubmitResult>> {
  const blocked = guardSalaryAdvance<HrSelfAdvanceSubmitResult>(deps);
  if (blocked) return blocked;
  const built = buildSelfAdvanceSubmitInput(draft, options);
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }
  try {
    const value = await deps.client.hr.self.salaryAdvance.submit(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}

export async function cancelHrSelfSalaryAdvance(
  deps: HrSalaryAdvanceActionDeps,
  requestId: string,
): Promise<HrTripsAdvanceOutcome<HrAdvanceActionResult>> {
  const blocked = guardSalaryAdvance<HrAdvanceActionResult>(deps);
  if (blocked) return blocked;
  const cleanId = requestId.trim();
  if (!cleanId) return { ok: false, reason: 'not-found' };
  try {
    const value = await deps.client.hr.self.salaryAdvance.cancel(buildAdvanceCancelInput(cleanId));
    return { ok: true, value };
  } catch (error) {
    return mapError(error, deps.onKernelError);
  }
}
