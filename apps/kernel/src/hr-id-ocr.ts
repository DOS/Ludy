// SPDX-License-Identifier: AGPL-3.0-only
// PDPL-safe memory-only CCCD/BHXH OCR autofill bridge (#5381 Stage 7D).
// Sends decoded bytes strictly in memory to ludy-extract (`hr_id_ocr`), zeroes the buffer in `finally`,
// validates/sanitizes a tainted proposal draft via @ludy/agent, records zero-PII audit metadata,
// and never writes images to disk, BlobStore, outbox, or database.
import { proposeIdOcrDraft } from '@ludy/agent';
import { ExtractServiceError, type ExtractClient, type ExtractResult } from '@ludy/extract-contract';
import {
  HR_ID_OCR_MAX_BYTES,
  type HrIdOcrAllowedMime,
  type HrIdOcrAutofillInput,
  type HrIdOcrAutofillResult,
} from '@ludy/kernel-contract';
import { DomainError, type Runtime, type UserActor } from '@ludy/kernel-runtime';

const extractClientByRuntime = new WeakMap<Runtime, ExtractClient>();

export function registerRuntimeExtractClient(runtime: Runtime, client: ExtractClient): void {
  extractClientByRuntime.set(runtime, client);
}

export function getRuntimeExtractClient(runtime: Runtime): ExtractClient | undefined {
  return extractClientByRuntime.get(runtime);
}

export function matchesMimeMagic(mimeType: HrIdOcrAllowedMime, bytes: Uint8Array): boolean {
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

export function decodeBase64Strict(rawBase64: string): Uint8Array {
  const cleaned = rawBase64.replace(/\s+/g, '');
  if (!cleaned || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    throw new DomainError('HR_ID_OCR_INVALID', 422, 'Dữ liệu tài liệu CCCD/BHXH không đúng định dạng base64');
  }
  const buf = Buffer.from(cleaned, 'base64');
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

export async function runHrIdOcrAutofill(params: {
  runtime: Runtime;
  orgId: string;
  actor: UserActor;
  mode: 'self' | 'admin';
  input: HrIdOcrAutofillInput;
  extract?: ExtractClient | undefined;
}): Promise<HrIdOcrAutofillResult> {
  const authorizeQuery =
    params.mode === 'self' ? 'hr.self.onboarding.ocr_authorize' : 'hr.payroll.employee.ocr_authorize';
  const auditCommand =
    params.mode === 'self' ? 'hr.self.onboarding.ocr_audit' : 'hr.payroll.employee.ocr_audit';

  await params.runtime.query(authorizeQuery, {}, { actor: params.actor, orgId: params.orgId });

  const bytes = decodeBase64Strict(params.input.fileBase64);
  try {
    if (bytes.byteLength === 0) {
      throw new DomainError('HR_ID_OCR_INVALID', 422, 'Tệp tài liệu CCCD/BHXH rỗng');
    }
    if (bytes.byteLength > HR_ID_OCR_MAX_BYTES) {
      throw new DomainError('HR_ID_OCR_TOO_LARGE', 413, 'Tệp tài liệu CCCD/BHXH vượt quá giới hạn 5 MB');
    }
    if (!matchesMimeMagic(params.input.mimeType, bytes)) {
      throw new DomainError(
        'HR_ID_OCR_INVALID',
        422,
        'Nội dung tệp không khớp định dạng PDF, PNG, JPEG hoặc WebP',
      );
    }

    const client = params.extract ?? getRuntimeExtractClient(params.runtime);
    if (!client) {
      return {
        available: false,
        reason: 'ocr_unavailable',
        draft: null,
        persistedRawImage: false,
        tainted: true,
        autoSaved: false,
      };
    }

    let extracted: ExtractResult<'hr_id_ocr'>;
    try {
      extracted = await client.extract('hr_id_ocr', bytes);
    } catch (error) {
      if (error instanceof ExtractServiceError) {
        return {
          available: false,
          reason: 'ocr_unavailable',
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
        throw new DomainError('HR_ID_OCR_TOO_LARGE', 413, extracted.message);
      }
      if (extracted.code === 'invalid') {
        throw new DomainError('HR_ID_OCR_INVALID', 422, extracted.message);
      }
      return {
        available: false,
        reason: 'ocr_unavailable',
        draft: null,
        persistedRawImage: false,
        tainted: true,
        autoSaved: false,
      };
    }

    const draft = proposeIdOcrDraft(extracted);
    await params.runtime.execute(
      auditCommand,
      {
        docKind: draft.documentKind,
        format: draft.format,
        detectedFieldCount: draft.detectedFieldCount,
      },
      { actor: params.actor, orgId: params.orgId },
    );

    return {
      available: true,
      reason: draft.textDetected ? 'ok' : 'no_embedded_text',
      draft,
      persistedRawImage: false,
      tainted: true,
      autoSaved: false,
    };
  } finally {
    // PDPL Law 91/2025/QH15: dispose raw document bytes immediately from memory.
    bytes.fill(0);
  }
}
