// SPDX-License-Identifier: AGPL-3.0-only
// Shared HTTP edge attachment upload/download helpers (Notes v2 #3561 and Projects Software Core #6340):
// streaming size-capped readers, magic-byte MIME sniffing, filename sanitization, and RFC 5987 Content-Disposition.
import { DomainError } from '@ludy/kernel-runtime';

export const ATTACHMENT_DEFAULT_MAX_BYTES = 26_214_400;
export const ATTACHMENT_DEFAULT_FILENAME_MAX = 255;
export const DOCX_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
export const XLSX_NOTE_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const ATTACHMENT_MARKUP_SNIFF_CHARS = 16_384;

function startsWith(bytes: Uint8Array, signature: readonly number[], offset = 0): boolean {
  if (bytes.byteLength < offset + signature.length) return false;
  for (let i = 0; i < signature.length; i++) {
    if (bytes[offset + i] !== signature[i]) return false;
  }
  return true;
}

function containsAscii(bytes: Uint8Array, needle: string, maxScan = bytes.byteLength): boolean {
  const end = Math.min(bytes.byteLength, maxScan) - needle.length;
  if (end < 0) return false;
  const first = needle.charCodeAt(0);
  for (let i = 0; i <= end; i++) {
    if (bytes[i] !== first) continue;
    let match = true;
    for (let j = 1; j < needle.length; j++) {
      if (bytes[i + j] !== needle.charCodeAt(j)) {
        match = false;
        break;
      }
    }
    if (match) return true;
  }
  return false;
}

function looksLikeMp3(bytes: Uint8Array): boolean {
  if (startsWith(bytes, [0x49, 0x44, 0x33])) return true;
  if (bytes.byteLength < 4) return false;
  const b0 = bytes[0] ?? 0;
  const b1 = bytes[1] ?? 0;
  const b2 = bytes[2] ?? 0;
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return false;
  const version = (b1 >> 3) & 0x03;
  const layer = (b1 >> 1) & 0x03;
  const bitrateIdx = (b2 >> 4) & 0x0f;
  const sampleIdx = (b2 >> 2) & 0x03;
  return version !== 1 && layer !== 0 && bitrateIdx !== 0 && bitrateIdx !== 0x0f && sampleIdx !== 3;
}

function looksLikeMp4Audio(bytes: Uint8Array): boolean {
  if (!startsWith(bytes, [0x66, 0x74, 0x79, 0x70], 4)) return false;
  if (bytes.byteLength < 12) return false;
  const brand = String.fromCharCode(bytes[8] ?? 0, bytes[9] ?? 0, bytes[10] ?? 0, bytes[11] ?? 0);
  return brand === 'M4A ' || brand === 'M4B ' || brand === 'mp42' || brand === 'isom' || brand === 'iso2' || brand === 'dash';
}

function looksLikePlainUtf8(bytes: Uint8Array): string | null {
  const sample = bytes.subarray(0, Math.min(bytes.byteLength, 64 * 1024));
  if (sample.includes(0)) return null;
  let decoded: string;
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(sample, { stream: sample.byteLength < bytes.byteLength });
  } catch {
    return null;
  }
  for (let i = 0; i < decoded.length; i++) {
    const c = decoded.charCodeAt(i);
    if (c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) return null;
    if (c === 0x7f) return null;
  }
  return decoded;
}

function skipLeadingMarkupWhitespace(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0c || code === 0xfeff) {
      i += 1;
    } else {
      break;
    }
  }
  return i;
}

function stripLeadingMarkupProlog(text: string): string {
  let i = skipLeadingMarkupWhitespace(text, 0);
  while (i < text.length) {
    if (text.startsWith('<!--', i)) {
      const close = text.indexOf('-->', i + 4);
      if (close < 0) break;
      i = skipLeadingMarkupWhitespace(text, close + 3);
      continue;
    }
    if (text.startsWith('<?', i)) {
      const close = text.indexOf('?>', i + 2);
      if (close < 0) break;
      i = skipLeadingMarkupWhitespace(text, close + 2);
      continue;
    }
    break;
  }
  return text.slice(i);
}

function lowerExtension(filename: string): string {
  const trimmed = filename.trim();
  const dot = trimmed.lastIndexOf('.');
  if (dot <= 0 || dot === trimmed.length - 1) return '';
  const ext = trimmed.slice(dot + 1).toLowerCase();
  return ext.length <= 10 ? ext : '';
}

export interface ClassifiedAttachment {
  contentType: string;
  extractStatus: 'pending' | 'skipped';
}

export function classifyAttachmentBytes(
  bytes: Uint8Array,
  filename: string,
  declaredType: string | null | undefined,
): ClassifiedAttachment {
  const ext = lowerExtension(filename);
  const declared = (declaredType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';

  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) {
    return { contentType: 'application/pdf', extractStatus: 'pending' };
  }
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return { contentType: 'image/png', extractStatus: 'skipped' };
  }
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) {
    return { contentType: 'image/jpeg', extractStatus: 'skipped' };
  }
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) {
    return { contentType: 'image/webp', extractStatus: 'skipped' };
  }
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) || startsWith(bytes, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) {
    return { contentType: 'image/gif', extractStatus: 'skipped' };
  }
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x41, 0x56, 0x45], 8)) {
    return { contentType: 'audio/wav', extractStatus: 'skipped' };
  }
  if (startsWith(bytes, [0x4f, 0x67, 0x67, 0x53])) {
    return { contentType: 'audio/ogg', extractStatus: 'skipped' };
  }
  if (startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) {
    return { contentType: 'audio/webm', extractStatus: 'skipped' };
  }
  if (looksLikeMp4Audio(bytes) && (ext === 'm4a' || ext === 'mp4' || declared.startsWith('audio/'))) {
    return { contentType: 'audio/mp4', extractStatus: 'skipped' };
  }
  if (looksLikeMp3(bytes)) {
    return { contentType: 'audio/mpeg', extractStatus: 'skipped' };
  }
  if (startsWith(bytes, [0x50, 0x4b, 0x03, 0x04]) || startsWith(bytes, [0x50, 0x4b, 0x05, 0x06])) {
    if (containsAscii(bytes, 'word/document.xml')) {
      return { contentType: DOCX_CONTENT_TYPE, extractStatus: 'pending' };
    }
    if (ext === 'xlsx' || containsAscii(bytes, 'xl/workbook.xml')) {
      return { contentType: XLSX_NOTE_CONTENT_TYPE, extractStatus: 'skipped' };
    }
    return { contentType: 'application/zip', extractStatus: 'skipped' };
  }

  const textHead = looksLikePlainUtf8(bytes);
  if (textHead !== null) {
    const trimmedLower = textHead.trimStart().slice(0, ATTACHMENT_MARKUP_SNIFF_CHARS).toLowerCase();
    const markupStart = stripLeadingMarkupProlog(trimmedLower);
    // Active markup (SVG, HTML, XHTML, XML) is never classified as inline-safe and never rendered inline.
    if (
      trimmedLower.includes('<svg') ||
      markupStart.startsWith('<!doctype svg') ||
      /<!doctype\s+svg(?=[\s>]|$)/.test(trimmedLower) ||
      ext === 'svg' ||
      declared === 'image/svg+xml'
    ) {
      return { contentType: 'image/svg+xml', extractStatus: 'skipped' };
    }
    const isXhtmlHint = ext === 'xhtml' || declared === 'application/xhtml+xml';
    if (
      !isXhtmlHint &&
      (markupStart.startsWith('<!doctype html') ||
        markupStart.startsWith('<html') ||
        /<!doctype\s+html(?=[\s>]|$)/.test(trimmedLower) ||
        /<html(?=[\s>/]|$)/.test(trimmedLower) ||
        ext === 'html' ||
        ext === 'htm' ||
        declared === 'text/html')
    ) {
      return { contentType: 'text/html', extractStatus: 'skipped' };
    }
    if (isXhtmlHint) {
      return { contentType: 'application/xhtml+xml', extractStatus: 'skipped' };
    }
    if (trimmedLower.startsWith('<?xml') || trimmedLower.startsWith('<') || ext === 'xml' || declared === 'text/xml' || declared === 'application/xml') {
      return { contentType: 'application/xml', extractStatus: 'skipped' };
    }
    if (ext === 'csv' || declared === 'text/csv') {
      return { contentType: 'text/csv', extractStatus: 'pending' };
    }
    if (ext === 'md' || ext === 'markdown' || declared === 'text/markdown') {
      return { contentType: 'text/markdown', extractStatus: 'pending' };
    }
    return { contentType: 'text/plain', extractStatus: 'pending' };
  }

  return { contentType: 'application/octet-stream', extractStatus: 'skipped' };
}

const DEFAULT_EXT_FOR_TYPE: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'application/pdf': 'pdf',
  [DOCX_CONTENT_TYPE]: 'docx',
  [XLSX_NOTE_CONTENT_TYPE]: 'xlsx',
  'application/zip': 'zip',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/ogg': 'ogg',
  'audio/mp4': 'm4a',
  'audio/webm': 'webm',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/csv': 'csv',
  'image/svg+xml': 'svg',
  'text/html': 'html',
  'application/xhtml+xml': 'xhtml',
  'application/xml': 'xml',
};

function sliceSafeUtf16(value: string, maxLen: number): string {
  let end = Math.min(value.length, Math.max(0, maxLen));
  if (end > 0) {
    const last = value.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  }
  return value.slice(0, end);
}

export function sanitizeAttachmentFilename(
  rawName: string | null | undefined,
  contentType: string,
  maxLength = ATTACHMENT_DEFAULT_FILENAME_MAX,
): string {
  const input = (rawName ?? '').trim();
  const chars: string[] = [];
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) continue;
    const ch = input[i] as string;
    if (ch === '/' || ch === '\\') {
      chars.push('_');
      continue;
    }
    chars.push(ch);
  }
  let cleaned = chars.join('').trim();
  while (cleaned.startsWith('.')) cleaned = cleaned.slice(1).trim();
  if (cleaned === '') {
    const ext = DEFAULT_EXT_FOR_TYPE[contentType] ?? 'bin';
    cleaned = `dinh-kem.${ext}`;
  } else if (lowerExtension(cleaned) === '') {
    const ext = DEFAULT_EXT_FOR_TYPE[contentType];
    if (ext) cleaned = `${cleaned}.${ext}`;
  }
  if (cleaned.length > maxLength) {
    const ext = lowerExtension(cleaned);
    if (ext !== '' && ext.length < 12) {
      const keep = maxLength - ext.length - 1;
      const stem = sliceSafeUtf16(cleaned, Math.max(1, keep)) || 'dinh-kem';
      cleaned = `${stem}.${ext}`;
    } else {
      cleaned = sliceSafeUtf16(cleaned, maxLength) || 'dinh-kem';
    }
  }
  return cleaned;
}

export function formatAttachmentContentDisposition(filename: string, mode: 'inline' | 'attachment'): string {
  const fallbackChars: string[] = [];
  for (let i = 0; i < filename.length && fallbackChars.length < 120; i++) {
    const code = filename.charCodeAt(i);
    const isSafeAscii =
      (code >= 0x30 && code <= 0x39) ||
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a) ||
      code === 0x2d ||
      code === 0x2e ||
      code === 0x5f;
    fallbackChars.push(isSafeAscii ? (filename[i] as string) : '_');
  }
  const asciiFallback = fallbackChars.join('').replace(/^_+/, '') || 'attachment';
  const encoded = encodeURIComponent(filename)
    .replace(/'/g, '%27')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/\*/g, '%2A');
  return `${mode}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

export async function readBoundedStream(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<Uint8Array> {
  if (!stream) return new Uint8Array(0);
  const maxMb = Math.max(1, Math.round(maxBytes / (1024 * 1024)));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new DomainError('TOO_LARGE', 413, `Tệp đính kèm vượt quá giới hạn ${maxMb} MB`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function readAttachmentUploadRequest(
  req: Request,
  maxBytes = ATTACHMENT_DEFAULT_MAX_BYTES,
): Promise<{
  bytes: Uint8Array;
  rawName: string;
  declaredType: string | null;
  formNotes?: string | null;
  formFields?: Record<string, string>;
}> {
  const maxMb = Math.max(1, Math.round(maxBytes / (1024 * 1024)));
  const contentLengthHeader = req.headers.get('content-length');
  if (contentLengthHeader !== null && req.headers.get('transfer-encoding') === null) {
    const declaredLength = Number(contentLengthHeader);
    // Allow 128 KiB multipart envelope overhead before parsing; file bytes themselves stay strictly capped at maxBytes.
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes + 128 * 1024) {
      throw new DomainError('TOO_LARGE', 413, `Tệp đính kèm vượt quá giới hạn ${maxMb} MB`);
    }
  }

  const contentType = req.headers.get('content-type') ?? '';
  if (contentType.toLowerCase().includes('multipart/form-data')) {
    const rawBody = await readBoundedStream(req.body, maxBytes + 128 * 1024);
    const copy = new Request(req.url, {
      method: req.method,
      headers: req.headers,
      body: new Uint8Array(rawBody),
    });
    const form = await copy.formData().catch(() => {
      throw new DomainError('INVALID', 400, 'Dữ liệu biểu mẫu tải lên không hợp lệ');
    });
    const entries = form.getAll('file').filter((entry): entry is File => entry instanceof File);
    if (entries.length === 0) throw new DomainError('NO_FILE', 400, 'Chưa chọn tệp đính kèm');
    if (entries.length > 1) {
      throw new DomainError('TOO_MANY_FILES', 413, 'Mỗi lượt chỉ tải lên 1 tệp đính kèm');
    }
    const file = entries[0] as File;
    if (file.size === 0) throw new DomainError('NO_FILE', 400, 'Tệp đính kèm rỗng');
    if (file.size > maxBytes) {
      throw new DomainError('TOO_LARGE', 413, `${file.name || 'Tệp'} vượt quá giới hạn ${maxMb} MB`);
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.byteLength === 0) throw new DomainError('NO_FILE', 400, 'Tệp đính kèm rỗng');
    if (bytes.byteLength > maxBytes) {
      throw new DomainError('TOO_LARGE', 413, `${file.name || 'Tệp'} vượt quá giới hạn ${maxMb} MB`);
    }
    const rawNotes = form.get('notes');
    const formNotes = typeof rawNotes === 'string' ? rawNotes : null;
    const formFields = Object.create(null) as Record<string, string>;
    let fieldCount = 0;
    for (const [k, v] of form.entries()) {
      if (typeof v === 'string' && !(k in formFields)) {
        formFields[k] = v;
        fieldCount += 1;
        if (fieldCount >= 16) break;
      }
    }
    return { bytes, rawName: file.name, declaredType: file.type || null, formNotes, formFields };
  }

  const bytes = await readBoundedStream(req.body, maxBytes);
  if (bytes.byteLength === 0) throw new DomainError('NO_FILE', 400, 'Tệp đính kèm rỗng');
  const url = new URL(req.url);
  const rawName = url.searchParams.get('filename') ?? req.headers.get('x-file-name') ?? 'dinh-kem';
  return { bytes, rawName, declaredType: contentType || null };
}
