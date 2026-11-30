// SPDX-License-Identifier: AGPL-3.0-only
// Client-side validation for receipt & invoice capture matching server limits (packages/kernel-contract & apps/kernel/src/sniff.ts).
// Pure functions: no I/O, no JS floating-point money math, erasable TypeScript only (issues #4887, #5636).

import { isSafeLocalReceiptUri, type CapturedReceiptAsset } from '../../platform/media.ts';
import { isPositiveMoney } from '../approvals/format.ts';

/** Matches MAX_UPLOAD_BYTES (25 MiB) in packages/kernel-contract/src/index.ts. */
export const MAX_RECEIPT_UPLOAD_BYTES = 25 * 1024 * 1024;
/** Matches DIRECT_UPLOAD_MAX_BYTES (4 MiB) in packages/kernel-contract/src/index.ts. */
export const DIRECT_RECEIPT_UPLOAD_MAX_BYTES = 4 * 1024 * 1024;

export const ACCEPTED_RECEIPT_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/pdf',
] as const;

export type AcceptedReceiptMimeType = (typeof ACCEPTED_RECEIPT_MIME_TYPES)[number];

const EXTENSIONS: Record<AcceptedReceiptMimeType, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
};

const MIME_ALIASES: Record<string, AcceptedReceiptMimeType> = {
  'image/jpeg': 'image/jpeg',
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'image/png': 'image/png',
  'image/webp': 'image/webp',
  'application/pdf': 'application/pdf',
};

export const MAX_CAPTURE_NOTE_LENGTH = 200;
export const MAX_FILENAME_LENGTH = 180;
const MAX_AMOUNT_INTEGER_DIGITS = 15;
// oxlint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/g;

export type ReceiptValidationErrorCode =
  | 'empty'
  | 'too_large'
  | 'unsupported_type'
  | 'invalid_source'
  | 'invalid_amount';

export interface ValidatedReceiptInput {
  uri: string | null;
  bytes: Uint8Array | null;
  filename: string;
  mimeType: AcceptedReceiptMimeType;
  sizeBytes: number;
  note: string | null;
  amountHint: string | null;
}

export type ReceiptValidationResult =
  | { ok: true; value: ValidatedReceiptInput }
  | { ok: false; reason: ReceiptValidationErrorCode };

function startsWith(bytes: Uint8Array, signature: readonly number[], offset = 0): boolean {
  if (bytes.length < offset + signature.length) return false;
  for (let i = 0; i < signature.length; i += 1) {
    if (bytes[offset + i] !== signature[i]) return false;
  }
  return true;
}

/**
 * Sniffs the true receipt file type from leading magic bytes, matching apps/kernel/src/sniff.ts.
 * Returns null if the bytes are not a supported JPEG, PNG, WEBP, or PDF document.
 */
export function sniffReceiptBytes(bytes: Uint8Array): AcceptedReceiptMimeType | null {
  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) return 'application/pdf';
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) {
    return 'image/webp';
  }
  return null;
}

export function normalizeReceiptMimeType(raw: string | null | undefined): AcceptedReceiptMimeType | null {
  if (typeof raw !== 'string') return null;
  const base = (raw.split(';')[0] ?? '').trim().toLowerCase();
  return MIME_ALIASES[base] ?? null;
}

export function extensionForReceiptMime(mimeType: AcceptedReceiptMimeType): string {
  return EXTENSIONS[mimeType];
}

/**
 * Strips path separators and control characters and aligns the file extension with the validated MIME type.
 */
export function sanitizeReceiptFilename(raw: string | null | undefined, mimeType: AcceptedReceiptMimeType): string {
  const cleaned = (typeof raw === 'string' ? raw : '')
    .replace(CONTROL_CHAR_RE, '')
    .replace(/(?:^|[\\/])\.\.(?=[\\/]|$)/g, '')
    .replace(/[\\/]+/g, '_')
    .replace(/^[._]+/, '')
    .trim();
  const withoutExt = cleaned.replace(/\.[a-z0-9]{1,8}$/i, '').replace(/^[._]+/, '').trim();
  const base = (withoutExt || 'chung-tu').slice(0, MAX_FILENAME_LENGTH);
  return `${base}.${EXTENSIONS[mimeType]}`;
}

export function normalizeCaptureNote(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(CONTROL_CHAR_RE, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.slice(0, MAX_CAPTURE_NOTE_LENGTH);
}

/**
 * Parses an optional user-typed amount hint into a canonical decimal string without JS number arithmetic.
 * Accepts common Vietnamese grouping ("150.000", "1 250 000") and decimal forms ("125.50", "125,50").
 * Returns `{ ok: true, value: null }` when empty, `{ ok: true, value: "<decimal>" }` when valid, or `{ ok: false }`.
 */
export function normalizeAmountHint(raw: string | null | undefined): { ok: true; value: string | null } | { ok: false } {
  if (typeof raw !== 'string') return { ok: true, value: null };
  const stripped = raw.replace(/\s+/g, '').replace(/[₫đ]/gi, '').trim();
  if (!stripped) return { ok: true, value: null };

  // Reject signs, letters, or repeated separators immediately.
  if (!/^\d[\d.,]*$/.test(stripped) || /[.,]{2,}/.test(stripped) || /[.,]$/.test(stripped)) {
    return { ok: false };
  }

  let canonical: string;
  const dotCount = (stripped.match(/\./g) ?? []).length;
  const commaCount = (stripped.match(/,/g) ?? []).length;

  if (dotCount === 0 && commaCount === 0) {
    canonical = stripped;
  } else if (dotCount > 0 && commaCount === 0) {
    const parts = stripped.split('.');
    const last = parts[parts.length - 1] ?? '';
    // Multiple dots (e.g. 1.250.000) or single dot followed by exactly 3 digits with non-zero leading digits (150.000)
    // is Vietnamese thousands grouping; 1-2 trailing digits (e.g. 125.50) is decimal.
    if (dotCount > 1) {
      const validGroups = parts.slice(1).every((part) => part.length === 3);
      if (!validGroups) return { ok: false };
      canonical = parts.join('');
    } else if (last.length === 3 && (parts[0] ?? '').length <= 3 && parts[0] !== '0') {
      canonical = parts.join('');
    } else if (last.length >= 1 && last.length <= 2) {
      canonical = `${parts[0] ?? '0'}.${last}`;
    } else {
      return { ok: false };
    }
  } else if (commaCount > 0 && dotCount === 0) {
    const parts = stripped.split(',');
    const last = parts[parts.length - 1] ?? '';
    if (commaCount > 1) {
      const validGroups = parts.slice(1).every((part) => part.length === 3);
      if (!validGroups) return { ok: false };
      canonical = parts.join('');
    } else if (last.length === 3 && (parts[0] ?? '').length <= 3 && parts[0] !== '0') {
      canonical = parts.join('');
    } else if (last.length >= 1 && last.length <= 2) {
      canonical = `${parts[0] ?? '0'}.${last}`;
    } else {
      return { ok: false };
    }
  } else {
    // Both "." and "," present: whichever appears last is the decimal separator (1-2 digits), the other is thousands grouping.
    const lastDot = stripped.lastIndexOf('.');
    const lastComma = stripped.lastIndexOf(',');
    const decimalSep = lastDot > lastComma ? '.' : ',';
    const groupSep = decimalSep === '.' ? ',' : '.';
    const [intSegment, fracSegment, extra] = stripped.split(decimalSep);
    if (!intSegment || !fracSegment || extra !== undefined || fracSegment.length < 1 || fracSegment.length > 2) {
      return { ok: false };
    }
    const groups = intSegment.split(groupSep);
    if (groups.length < 2 || !groups.slice(1).every((g) => g.length === 3)) {
      return { ok: false };
    }
    canonical = `${groups.join('')}.${fracSegment}`;
  }

  const [intPart = '', fracPart = ''] = canonical.split('.');
  const normalizedInt = intPart.replace(/^0+(?=\d)/, '');
  if (normalizedInt.length > MAX_AMOUNT_INTEGER_DIGITS) return { ok: false };
  const normalizedFrac = fracPart.replace(/0+$/, '');
  const finalValue = normalizedFrac ? `${normalizedInt}.${normalizedFrac}` : normalizedInt;

  if (!isPositiveMoney(finalValue)) return { ok: false };
  return { ok: true, value: finalValue };
}

/**
 * Validates a captured receipt asset and optional note/amount hint before adding to the upload queue.
 */
export function validateReceiptCapture(input: {
  asset: CapturedReceiptAsset;
  note?: string | null;
  amountHint?: string | null;
}): ReceiptValidationResult {
  const { asset } = input;
  const bytes = asset.bytes ?? null;
  const uri = asset.uri ? asset.uri.trim() : null;

  if (!bytes && !isSafeLocalReceiptUri(uri)) {
    return { ok: false, reason: 'invalid_source' };
  }
  if (uri !== null && !isSafeLocalReceiptUri(uri)) {
    return { ok: false, reason: 'invalid_source' };
  }

  const effectiveSize = bytes ? bytes.byteLength : asset.sizeBytes;
  if (!Number.isFinite(effectiveSize) || effectiveSize <= 0) {
    return { ok: false, reason: 'empty' };
  }
  if (effectiveSize > MAX_RECEIPT_UPLOAD_BYTES) {
    return { ok: false, reason: 'too_large' };
  }

  const declaredMime = normalizeReceiptMimeType(asset.mimeType);
  let resolvedMime: AcceptedReceiptMimeType | null = declaredMime;
  if (bytes) {
    const sniffed = sniffReceiptBytes(bytes);
    if (!sniffed) {
      return { ok: false, reason: 'unsupported_type' };
    }
    resolvedMime = sniffed;
  } else if (!resolvedMime) {
    return { ok: false, reason: 'unsupported_type' };
  }

  const parsedAmount = normalizeAmountHint(input.amountHint);
  if (!parsedAmount.ok) {
    return { ok: false, reason: 'invalid_amount' };
  }

  return {
    ok: true,
    value: {
      uri,
      bytes,
      filename: sanitizeReceiptFilename(asset.filename, resolvedMime),
      mimeType: resolvedMime,
      sizeBytes: Math.trunc(effectiveSize),
      note: normalizeCaptureNote(input.note),
      amountHint: parsedAmount.value,
    },
  };
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.trunc(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(mb >= 10 ? 1 : 2)} MB`;
}
