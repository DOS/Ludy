// SPDX-License-Identifier: AGPL-3.0-only
// Saves a file the server built and sent back inside an answer as base64 (a transcript export, #4817): a link to a Blob, clicked once and let go.

export const MAX_BASE64_DECODED_BYTES = 100 * 1024 * 1024;
export const MAX_DOWNLOAD_FILENAME_CODE_POINTS = 180;

const MAX_BASE64_ENCODED_CHARS = Math.ceil(MAX_BASE64_DECODED_BYTES / 3) * 4;
const MAX_BASE64_RAW_CHARS = MAX_BASE64_ENCODED_CHARS * 2;
const HAS_ASCII_WHITESPACE_RE = /[\t\n\f\r ]/;
const ASCII_WHITESPACE_RE = /[\t\n\f\r ]+/g;
const BASE64_PATTERN_RE = /^[A-Za-z0-9+/]*={0,2}$/;

const FALLBACK_MIME_TYPE = 'application/octet-stream';
const MAX_MIME_TYPE_LENGTH = 256;
const UNSAFE_MIME_CHARS_RE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const UTF8_CHARSET_PARAM_RE = /^charset\s*=\s*(?:"utf-8"|utf-8)$/i;
const ALLOWED_DOWNLOAD_MIME_TYPES = new Set<string>([
  'text/plain',
  'application/x-subrip',
  'text/vtt',
  'text/csv',
  'application/json',
  'application/pdf',
  'application/zip',
  'application/octet-stream',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
]);

// C0/C1 controls (Cc), bidi/zero-width/format chars (Cf), lone UTF-16 surrogates (Cs), line/paragraph separators (Zl/Zp),
// invisible filler chars, Unicode Tags (U+E0000..U+E007F), POSIX/Windows path separators (/ and \), and Windows-illegal chars.
const UNSAFE_FILENAME_CHARS_RE =
  /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\u034F\u115F\u1160\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}<>:"|?*\\/]+/gu;
const WINDOWS_RESERVED_BASENAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu;
const SAFE_EXTENSION_RE = /^\.[A-Za-z0-9]{1,15}$/u;
const FALLBACK_FILENAME = 'download';
const MAX_RAW_FILENAME_LENGTH = 4096;
const RAW_FILENAME_PREFIX_KEEP = 2048;
const RAW_FILENAME_SUFFIX_KEEP = 64;
const SINGLE_WHITESPACE_RE = /\s/u;
const BLOB_REVOKE_DELAY_MS = 10_000;

function trimDotsAndWhitespace(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end) {
    const ch = value[start]!;
    if (ch !== '.' && !SINGLE_WHITESPACE_RE.test(ch)) break;
    start++;
  }
  while (end > start) {
    const ch = value[end - 1]!;
    if (ch !== '.' && !SINGLE_WHITESPACE_RE.test(ch)) break;
    end--;
  }
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

function truncateCodePoints(value: string, maxCodePoints: number): string {
  if (maxCodePoints <= 0) return '';
  let count = 0;
  let cut = '';
  for (const ch of value) {
    if (count >= maxCodePoints) break;
    cut += ch;
    count++;
  }
  return cut;
}

function revokeObjectUrlSafely(url: string): void {
  if (typeof URL !== 'undefined' && URL !== null && typeof URL.revokeObjectURL === 'function') {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Best-effort cleanup.
    }
  }
}

/** Sanitizes a download MIME type against the allowlist of non-scriptable export types, preserving optional `; charset=utf-8`. */
export function sanitizeDownloadMimeType(mimeType: unknown): string {
  if (typeof mimeType !== 'string' || mimeType.length === 0 || mimeType.length > MAX_MIME_TYPE_LENGTH) {
    return FALLBACK_MIME_TYPE;
  }
  if (UNSAFE_MIME_CHARS_RE.test(mimeType)) {
    return FALLBACK_MIME_TYPE;
  }
  const parts = mimeType.trim().split(';');
  const essence = parts[0]?.trim().toLowerCase() ?? '';
  if (!ALLOWED_DOWNLOAD_MIME_TYPES.has(essence)) {
    return FALLBACK_MIME_TYPE;
  }
  if (parts.length === 1) {
    return essence;
  }
  if (parts.length === 2 && UTF8_CHARSET_PARAM_RE.test(parts[1]?.trim() ?? '')) {
    return `${essence}; charset=utf-8`;
  }
  return FALLBACK_MIME_TYPE;
}

/** Sanitizes a download filename: NFC normalization, strips controls/BiDi/surrogates/path separators/Windows-illegal chars, neutralizes traversal and reserved device names, and caps length while preserving extension. */
export function sanitizeDownloadFilename(filename: unknown): string {
  if (typeof filename !== 'string') return FALLBACK_FILENAME;

  const bounded =
    filename.length > MAX_RAW_FILENAME_LENGTH
      ? `${filename.slice(0, RAW_FILENAME_PREFIX_KEEP)}${filename.slice(-RAW_FILENAME_SUFFIX_KEEP)}`
      : filename;

  const cleaned = trimDotsAndWhitespace(
    bounded
      .replace(UNSAFE_FILENAME_CHARS_RE, '')
      .normalize('NFC')
      .replace(UNSAFE_FILENAME_CHARS_RE, '')
      .replace(/\s+/gu, ' ')
      .replace(/\.{2,}/gu, '.'),
  );

  if (cleaned === '') return FALLBACK_FILENAME;

  const lastDot = cleaned.lastIndexOf('.');
  const candidateExt = lastDot > 0 ? cleaned.slice(lastDot) : '';
  const hasPreservableExt = candidateExt !== '' && SAFE_EXTENSION_RE.test(candidateExt);
  const ext = hasPreservableExt ? candidateExt : '';
  let stem = hasPreservableExt ? trimDotsAndWhitespace(cleaned.slice(0, lastDot)) : cleaned;

  if (stem === '') return FALLBACK_FILENAME;

  const stemBudget = MAX_DOWNLOAD_FILENAME_CODE_POINTS - ext.length;
  stem = trimDotsAndWhitespace(truncateCodePoints(stem, stemBudget));
  if (stem === '') return FALLBACK_FILENAME;

  const leadingSegment = stem.split('.')[0]?.trim() ?? '';
  if (WINDOWS_RESERVED_BASENAME_RE.test(leadingSegment)) {
    stem = trimDotsAndWhitespace(truncateCodePoints(`_${stem}`, stemBudget));
  }

  return stem === '' ? FALLBACK_FILENAME : `${stem}${ext}`;
}

/** The bytes of a base64 string, validated and bounded to prevent runaway allocations. */
export function bytesOfBase64(base64: string): Uint8Array<ArrayBuffer> {
  if (typeof base64 !== 'string') {
    throw new RangeError('Base64 payload must be a string');
  }
  if (base64.length > MAX_BASE64_RAW_CHARS) {
    throw new RangeError('Base64 payload exceeds maximum allowed size');
  }
  const compact = HAS_ASCII_WHITESPACE_RE.test(base64) ? base64.replace(ASCII_WHITESPACE_RE, '') : base64;
  if (compact.length === 0) {
    return new Uint8Array(0);
  }
  if (compact.length > MAX_BASE64_ENCODED_CHARS) {
    throw new RangeError('Base64 payload exceeds maximum allowed size');
  }
  const padding = compact.endsWith('==') ? 2 : compact.endsWith('=') ? 1 : 0;
  if (compact.length % 4 === 1 || (padding > 0 && compact.length % 4 !== 0)) {
    throw new RangeError('Invalid base64 payload');
  }
  const decodedLength = Math.floor((compact.length * 3) / 4) - padding;
  if (decodedLength > MAX_BASE64_DECODED_BYTES) {
    throw new RangeError('Base64 payload exceeds maximum allowed size');
  }
  if (!BASE64_PATTERN_RE.test(compact)) {
    throw new RangeError('Invalid base64 payload');
  }

  let binary: string;
  try {
    binary = atob(compact);
  } catch {
    throw new RangeError('Invalid base64 payload');
  }

  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function saveBase64File(file: { filename: string; mimeType: string; contentBase64: string }): void {
  if (
    typeof document === 'undefined' ||
    document === null ||
    typeof document.createElement !== 'function' ||
    !document.body ||
    typeof document.body.appendChild !== 'function' ||
    typeof URL === 'undefined' ||
    URL === null ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return;
  }

  const bytes = bytesOfBase64(file.contentBase64);
  const safeMimeType = sanitizeDownloadMimeType(file.mimeType);
  const safeFilename = sanitizeDownloadFilename(file.filename);
  const url = URL.createObjectURL(new Blob([bytes], { type: safeMimeType }));

  let revokeScheduled = false;
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = safeFilename;
    link.rel = 'noopener noreferrer';
    if (link.style && typeof link.style === 'object') {
      link.style.display = 'none';
    }
    document.body.appendChild(link);
    try {
      link.click();
    } finally {
      try {
        if (typeof link.remove === 'function') {
          link.remove();
        } else if (link.parentNode && typeof link.parentNode.removeChild === 'function') {
          link.parentNode.removeChild(link);
        }
      } catch {
        // Best-effort DOM cleanup so click errors are not masked.
      }
    }
  } finally {
    // Let go of the address a moment later: some browsers have not started the save when click() returns.
    try {
      if (typeof setTimeout === 'function') {
        setTimeout(() => revokeObjectUrlSafely(url), BLOB_REVOKE_DELAY_MS);
        revokeScheduled = true;
      }
    } catch {
      // Scheduling failed; revoke immediately below so the Blob URL cannot leak.
    }
    if (!revokeScheduled) {
      revokeObjectUrlSafely(url);
    }
  }
}
