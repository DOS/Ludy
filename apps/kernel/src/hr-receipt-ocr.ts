// SPDX-License-Identifier: AGPL-3.0-only
// Sandboxed memory-only receipt/invoice OCR autofill bridge (#5420 Stage 8A / B1).
// Decodes uploaded bytes strictly in memory (`<= 5 MB`, PDF/PNG/JPEG/WebP magic-byte verified),
// calls `ludy-extract` (`hr_receipt_ocr`), optionally refines structured fields via metered `Ly`
// (`hr.receipt_ocr`, `tainted: true`) outside any DB transaction, zeroes the byte buffer in `finally`,
// and never persists raw receipt images to disk, BlobStore, outbox, or database.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  proposeReceiptOcrDraft,
  withAiScope,
  type AiMeter,
  type HrReceiptOcrProposalDraft,
  type InboxReader,
} from '@ludy/agent';
import { ExtractServiceError, type ExtractClient, type ExtractResult } from '@ludy/extract-contract';
import {
  HR_RECEIPT_OCR_MAX_BYTES,
  type HrReceiptAttachmentMeta,
  type HrReceiptOcrAllowedMime,
  type HrReceiptOcrAuthorizeResult,
  type HrReceiptOcrAutofillInput,
  type HrReceiptOcrAutofillResult,
  type HrStaffExpenseCategoryValue,
  type HrStaffExpenseOcrAutofillInput,
  type HrStaffExpenseOcrAutofillResult,
} from '@ludy/kernel-contract';
import { DomainError, sha256Hex, type Runtime, type UserActor } from '@ludy/kernel-runtime';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';
import { getRuntimeExtractClient } from './hr-id-ocr.ts';

export interface HrReceiptOcrAi {
  reader: Partial<Pick<InboxReader, 'receiptOcr'>> | null;
  budget: DraftBudget;
}

export function hrReceiptOcrAi(
  reader: HrReceiptOcrAi['reader'],
  budget: DraftBudget,
): HrReceiptOcrAi {
  return { reader, budget };
}

class HrReceiptAiStoppedError extends Error {
  constructor() {
    super('AI kill switch is active');
    this.name = 'HrReceiptAiStoppedError';
  }
}

function matchesMimeMagic(mimeType: HrReceiptOcrAllowedMime, bytes: Uint8Array): boolean {
  if (mimeType === 'application/pdf') {
    return (
      bytes.byteLength >= 5 &&
      bytes[0] === 0x25 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x44 &&
      bytes[3] === 0x46 &&
      bytes[4] === 0x2d
    );
  }
  if (mimeType === 'image/png') {
    return (
      bytes.byteLength >= 8 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    );
  }
  if (mimeType === 'image/jpeg') {
    return bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  return (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  );
}

function decodeBase64Strict(rawBase64: string): Uint8Array {
  const cleaned = rawBase64.replace(/\s+/g, '');
  if (!cleaned || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    throw new DomainError(
      'HR_RECEIPT_OCR_INVALID',
      422,
      'Dữ liệu chứng từ hoàn ứng không đúng định dạng base64',
    );
  }
  const buf = Buffer.from(cleaned, 'base64');
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function mapReceiptCategoryToStaffExpenseCategory(
  category: HrReceiptOcrProposalDraft['category'],
): HrStaffExpenseCategoryValue {
  switch (category) {
    case 'transport':
      return 'transport_grab';
    case 'meal':
    case 'client_hospitality':
      return 'client_hospitality';
    case 'lodging':
    case 'other':
      return 'utilities_other';
  }
}

async function runReceiptOcrCore(params: {
  runtime: Runtime;
  orgId: string;
  actor: UserActor;
  authorizeQuery: string;
  auditCommand: string;
  authInput: Record<string, unknown>;
  fileName: string;
  mimeType: HrReceiptOcrAllowedMime;
  fileBase64: string;
  extract?: ExtractClient | undefined;
  ai?: HrReceiptOcrAi | undefined;
  meter?: AiMeter | 'runtime' | undefined;
  meterOptions?: MeterOptions | undefined;
}): Promise<HrReceiptOcrAutofillResult> {
  const authz = await params.runtime.query<HrReceiptOcrAuthorizeResult>(
    params.authorizeQuery,
    params.authInput,
    {
      actor: params.actor,
      orgId: params.orgId,
    },
  );

  const bytes = decodeBase64Strict(params.fileBase64);
  try {
    if (bytes.byteLength === 0) {
      throw new DomainError('HR_RECEIPT_OCR_INVALID', 422, 'Tệp chứng từ hoàn ứng rỗng');
    }
    if (bytes.byteLength > HR_RECEIPT_OCR_MAX_BYTES) {
      throw new DomainError(
        'HR_RECEIPT_OCR_TOO_LARGE',
        413,
        'Tệp chứng từ hoàn ứng vượt quá giới hạn 5 MB',
      );
    }
    if (!matchesMimeMagic(params.mimeType, bytes)) {
      throw new DomainError(
        'HR_RECEIPT_OCR_INVALID',
        422,
        'Nội dung tệp không khớp định dạng PDF, PNG, JPEG hoặc WebP',
      );
    }

    const receiptMeta: HrReceiptAttachmentMeta = {
      filename: params.fileName.trim().slice(0, 255),
      mimeType: params.mimeType,
      sizeBytes: bytes.byteLength,
      sha256: sha256Hex(bytes),
    };

    const client = params.extract ?? getRuntimeExtractClient(params.runtime);
    if (!client) {
      return {
        available: false,
        reason: 'ocr_unavailable',
        receiptMeta,
        draft: null,
        persistedRawImage: false,
        tainted: true,
        autoSaved: false,
      };
    }

    let extracted: ExtractResult<'hr_receipt_ocr'>;
    try {
      extracted = await client.extract('hr_receipt_ocr', bytes);
    } catch (error) {
      if (error instanceof ExtractServiceError) {
        return {
          available: false,
          reason: 'ocr_unavailable',
          receiptMeta,
          draft: null,
          persistedRawImage: false,
          tainted: true,
          autoSaved: false,
        };
      }
      throw error;
    }

    if (!extracted.ok) {
      if (extracted.code === 'too_large') {
        throw new DomainError('HR_RECEIPT_OCR_TOO_LARGE', 413, extracted.message);
      }
      if (extracted.code === 'invalid') {
        throw new DomainError('HR_RECEIPT_OCR_INVALID', 422, extracted.message);
      }
      return {
        available: false,
        reason: 'ocr_unavailable',
        receiptMeta,
        draft: null,
        persistedRawImage: false,
        tainted: true,
        autoSaved: false,
      };
    }

    const forbiddenNames = authz.employeeName ? [authz.employeeName] : [];
    const ask = params.ai?.reader?.receiptOcr;
    let draft: HrReceiptOcrProposalDraft;

    if (!extracted.textDetected || !extracted.textSnippet.trim()) {
      draft = await proposeReceiptOcrDraft(extracted, {
        generate: null,
        aiDisabledReason: 'no_text',
        forbiddenNames,
      });
    } else if (!ask || authz.aiStopped) {
      draft = await proposeReceiptOcrDraft(extracted, {
        generate: null,
        aiDisabledReason: 'off',
        forbiddenNames,
      });
    } else if (authz.aiBudgetSpent) {
      draft = await proposeReceiptOcrDraft(extracted, {
        generate: null,
        aiDisabledReason: 'budget',
        forbiddenNames,
      });
    } else {
      const ticket = params.ai!.budget.take(params.orgId, params.actor.userId);
      if (!ticket.allowed) {
        draft = await proposeReceiptOcrDraft(extracted, {
          generate: null,
          aiDisabledReason: 'rate_limited',
          forbiddenNames,
        });
      } else {
        const isStoppedNow = async (): Promise<boolean> => {
          const fresh = await params.runtime.query<HrReceiptOcrAuthorizeResult>(
            params.authorizeQuery,
            params.authInput,
            { actor: params.actor, orgId: params.orgId },
          );
          return fresh.aiStopped;
        };
        const meterSource = params.meter ?? 'runtime';
        const baseMeter =
          meterSource === 'runtime'
            ? memberMeter(params.runtime, params.actor, params.meterOptions ?? {})
            : meterSource;
        const guardedMeter = guardAiMeter(baseMeter, {
          isStopped: isStoppedNow,
          stoppedError: () => new HrReceiptAiStoppedError(),
          checkStoppedAfterAdmit: true,
          onAdmitRejected: () => ticket.refund?.(),
        });

        try {
          draft = await withAiScope({ orgId: params.orgId, meter: guardedMeter }, () =>
            ask(extracted, { forbiddenNames }),
          );
          if (await isStoppedNow()) {
            throw new HrReceiptAiStoppedError();
          }
        } catch (error: unknown) {
          if (error instanceof HrReceiptAiStoppedError) {
            draft = await proposeReceiptOcrDraft(extracted, {
              generate: null,
              aiDisabledReason: 'off',
              forbiddenNames,
            });
          } else if (error instanceof AiBudgetExhaustedError) {
            draft = await proposeReceiptOcrDraft(extracted, {
              generate: null,
              aiDisabledReason: 'budget',
              forbiddenNames,
            });
          } else if (error instanceof AiMeterMissingError) {
            throw error;
          } else if (
            error instanceof DomainError &&
            (error.status === 401 || error.status === 403 || error.status === 404)
          ) {
            throw error;
          } else {
            console.error(
              '[hr-receipt-ocr] Ly refinement failed',
              error instanceof Error ? error.name : typeof error,
            );
            draft = await proposeReceiptOcrDraft(extracted, {
              generate: null,
              aiDisabledReason: 'unavailable',
              forbiddenNames,
            });
          }
        } finally {
          ticket.release();
        }
      }
    }

    await params.runtime.execute(
      params.auditCommand,
      {
        format: draft.format,
        detectedFieldCount: draft.detectedFieldCount,
        aiReason: draft.ai.reason,
      },
      { actor: params.actor, orgId: params.orgId },
    );

    return {
      available: true,
      reason: draft.textDetected ? 'ok' : 'no_embedded_text',
      receiptMeta,
      draft,
      persistedRawImage: false,
      tainted: true,
      autoSaved: false,
    };
  } finally {
    // PDPL Law 91/2025/QH15: zero raw receipt document bytes immediately from memory.
    bytes.fill(0);
  }
}

export async function runHrReceiptOcrAutofill(params: {
  runtime: Runtime;
  orgId: string;
  actor: UserActor;
  mode: 'self' | 'admin';
  input: HrReceiptOcrAutofillInput;
  extract?: ExtractClient | undefined;
  ai?: HrReceiptOcrAi | undefined;
  meter?: AiMeter | 'runtime' | undefined;
  meterOptions?: MeterOptions | undefined;
}): Promise<HrReceiptOcrAutofillResult> {
  return runReceiptOcrCore({
    runtime: params.runtime,
    orgId: params.orgId,
    actor: params.actor,
    authorizeQuery:
      params.mode === 'self'
        ? 'hr.self.business_trip_expense.ocr_authorize'
        : 'hr.business_trip_expense.ocr_authorize',
    auditCommand:
      params.mode === 'self'
        ? 'hr.self.business_trip_expense.ocr_audit'
        : 'hr.business_trip_expense.ocr_audit',
    authInput: params.input.tripRequestId ? { tripRequestId: params.input.tripRequestId } : {},
    fileName: params.input.fileName,
    mimeType: params.input.mimeType,
    fileBase64: params.input.fileBase64,
    extract: params.extract,
    ai: params.ai,
    meter: params.meter,
    meterOptions: params.meterOptions,
  });
}

export async function runHrStaffExpenseOcrAutofill(params: {
  runtime: Runtime;
  orgId: string;
  actor: UserActor;
  input: HrStaffExpenseOcrAutofillInput;
  extract?: ExtractClient | undefined;
  ai?: HrReceiptOcrAi | undefined;
  meter?: AiMeter | 'runtime' | undefined;
  meterOptions?: MeterOptions | undefined;
}): Promise<HrStaffExpenseOcrAutofillResult> {
  const result = await runReceiptOcrCore({
    runtime: params.runtime,
    orgId: params.orgId,
    actor: params.actor,
    authorizeQuery: 'hr.self.staff_expense.ocr_authorize',
    auditCommand: 'hr.self.staff_expense.ocr_audit',
    authInput: {},
    fileName: params.input.fileName,
    mimeType: params.input.mimeType,
    fileBase64: params.input.fileBase64,
    extract: params.extract,
    ai: params.ai,
    meter: params.meter,
    meterOptions: params.meterOptions,
  });
  return {
    available: result.available,
    reason: result.reason,
    receiptMeta: result.receiptMeta,
    draft: result.draft
      ? {
          ...result.draft,
          category: mapReceiptCategoryToStaffExpenseCategory(result.draft.category),
        }
      : null,
    persistedRawImage: false,
    tainted: true,
    autoSaved: false,
  };
}
