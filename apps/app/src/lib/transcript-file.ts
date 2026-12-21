// SPDX-License-Identifier: AGPL-3.0-only
// The transcript file a recorder picks in the new meeting form (Meetings #6177): checked here with the contract's own parser before it is sent, so the person reads what is wrong (or how many lines were found) at once.
// The server parses the same text again and is the one that decides; nothing here is trusted.
import {
  TRANSCRIPT_EXTRACT_ERROR_CODES,
  TRANSCRIPT_EXTRACT_MAX_BYTES,
  TRANSCRIPT_FILE_BODY_MAX,
  TRANSCRIPT_FILE_BYTES_MAX,
  TranscriptFileError,
  parseTranscriptFile,
  type TranscriptExtractErrorCode,
  type TranscriptFileErrorCode,
  type TranscriptFileFormat,
} from '@ludy/kernel-contract';

export type TranscriptFileProblem =
  | 'type'
  | 'size'
  | 'read'
  | 'RATE_LIMITED'
  | 'TRANSCRIPT_EXTRACT_TIMEOUT'
  | TranscriptFileErrorCode
  | TranscriptExtractErrorCode;

export interface PickedTranscriptFile {
  name: string;
  format: TranscriptFileFormat;
  text: string;
  count: number;
  estimated: boolean;
}

export type ReadTranscriptFileResult = { ok: true; file: PickedTranscriptFile } | { ok: false; problem: TranscriptFileProblem };

const TITLE_MAX_UNITS = 200;
const TEXT_ENCODER = new TextEncoder();
const TRANSCRIPT_EXTRACT_ERROR_SET: ReadonlySet<string> = new Set<string>(TRANSCRIPT_EXTRACT_ERROR_CODES);
const CONTROL_OR_FORMAT_RE = /[\p{Cc}\p{Cf}]/u;
const CONTROL_OR_FORMAT_GLOBAL_RE = /[\p{Cc}\p{Cf}]/gu;
const LINE_SEPARATOR_RE = /[\p{Zl}\p{Zp}]/u;
const LONE_SURROGATE_RE = /\p{Cs}/u;
const LONE_SURROGATE_GLOBAL_RE = /\p{Cs}/gu;
const WHITESPACE_SEPARATOR_RE = /[\t\n\v\f\r\u0085\u2028\u2029]+/g;

// Every UTF-16 code unit encodes to at least 1 UTF-8 byte in JSON plus 2 surrounding quotes, so length + 2 is an exact lower bound.
function jsonBodyExceedsLimit(text: string): boolean {
  if (text.length + 2 > TRANSCRIPT_FILE_BODY_MAX) return true;
  return TEXT_ENCODER.encode(JSON.stringify(text)).byteLength > TRANSCRIPT_FILE_BODY_MAX;
}

function cleanFileBaseName(name: string): string | null {
  if (typeof name !== 'string' || name.length === 0) return null;
  if (CONTROL_OR_FORMAT_RE.test(name) || LINE_SEPARATOR_RE.test(name) || LONE_SURROGATE_RE.test(name)) {
    return null;
  }
  const lastSep = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
  const base = (lastSep >= 0 ? name.slice(lastSep + 1) : name).trim();
  return base.length > 0 ? base : null;
}

function fileExtensionOf(name: string): string | null {
  const base = cleanFileBaseName(name);
  if (base === null) return null;
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return null;
  const stem = base.slice(0, dot).trim();
  if (stem.length === 0 || /^[.\s]+$/.test(stem)) return null;
  const ext = base.slice(dot + 1).toLowerCase();
  return ext.length > 0 ? ext : null;
}

function truncateUtf16Safe(value: string, maxUnits: number): string {
  if (maxUnits <= 0 || value.length === 0) return '';
  if (value.length <= maxUnits) return value.trimEnd();
  let end = maxUnits;
  const lastUnit = value.charCodeAt(end - 1);
  if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end).trimEnd();
}

// The format a file name says, or null for a name that says none of the three.
export function transcriptFileFormat(name: string): TranscriptFileFormat | null {
  const ext = fileExtensionOf(name);
  if (ext === 'vtt' || ext === 'srt' || ext === 'txt') return ext;
  return null;
}

// Whether a picked file should go through the server-side .docx / .pdf extraction relay (#7688).
export function needsServerTranscriptExtract(name: string): boolean {
  const ext = fileExtensionOf(name);
  return ext === 'docx' || ext === 'pdf';
}

// Whether a picked file is a .docx transcript (kept for compatibility with Slice 1 callers).
export function isDocxTranscriptFile(name: string): boolean {
  return fileExtensionOf(name) === 'docx';
}

// Fast client-side refusal for unsupported document extensions before hitting the network.
export function unsupportedDocumentProblem(name: string): TranscriptExtractErrorCode | null {
  const ext = fileExtensionOf(name);
  if (ext === 'docm' || ext === 'dotm' || ext === 'doc') {
    return 'TRANSCRIPT_EXTRACT_MACRO_OR_OLD';
  }
  return null;
}

// Validates a .docx or .pdf file's size on the client before uploading.
export function checkDocxTranscriptSize(file: File): TranscriptExtractErrorCode | null {
  const { size } = file;
  if (size === Number.POSITIVE_INFINITY || (Number.isFinite(size) && size > TRANSCRIPT_EXTRACT_MAX_BYTES)) {
    return 'TRANSCRIPT_EXTRACT_TOO_LARGE';
  }
  if (!Number.isFinite(size) || size <= 0) {
    return 'TRANSCRIPT_EXTRACT_NO_FILE';
  }
  return null;
}

// Maps an error thrown by extractMeetingTranscriptDocx to a closed problem key.
export function transcriptExtractProblemOf(error: unknown): TranscriptFileProblem {
  if (error === null || (typeof error !== 'object' && typeof error !== 'function')) {
    return 'TRANSCRIPT_EXTRACT_FAILED';
  }
  let code: unknown;
  try {
    code = (error as { code?: unknown }).code;
  } catch {
    return 'TRANSCRIPT_EXTRACT_FAILED';
  }
  if (typeof code === 'string') {
    if (TRANSCRIPT_EXTRACT_ERROR_SET.has(code)) {
      return code as TranscriptExtractErrorCode;
    }
    if (code === 'RATE_LIMITED') return 'RATE_LIMITED';
    if (code === 'TRANSCRIPT_EXTRACT_TIMEOUT') return 'TRANSCRIPT_EXTRACT_TIMEOUT';
  }
  return 'TRANSCRIPT_EXTRACT_FAILED';
}

// A meeting name from a file name: the basename without its extension, control/bidi characters, or underscores.
export function titleFromFileName(name: string): string {
  if (typeof name !== 'string' || name.length === 0) return '';
  const lastSep = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
  const base = lastSep >= 0 ? name.slice(lastSep + 1) : name;
  const cleaned = base
    .replace(WHITESPACE_SEPARATOR_RE, ' ')
    .replace(LONE_SURROGATE_GLOBAL_RE, '')
    .replace(CONTROL_OR_FORMAT_GLOBAL_RE, '')
    .normalize('NFC')
    .trim();
  const withoutExt = cleaned.replace(/\.(vtt|srt|txt|docx|pdf)$/i, '');
  const normalized = withoutExt.replace(/_+/g, ' ').replace(/\s+/g, ' ').trim();
  return truncateUtf16Safe(normalized, TITLE_MAX_UNITS);
}

// Parses plain text returned by the .docx extractor through the same txt parser and body cap as .txt uploads.
export function parseExtractedTranscriptText(name: string, text: string, defaultSpeaker: string): ReadTranscriptFileResult {
  if (typeof text !== 'string') {
    return { ok: false, problem: 'TRANSCRIPT_EXTRACT_FAILED' };
  }
  if (jsonBodyExceedsLimit(text)) {
    return { ok: false, problem: 'TRANSCRIPT_EXTRACT_TEXT_TOO_LONG' };
  }
  try {
    const parsed = parseTranscriptFile('txt', text, { defaultSpeaker });
    return { ok: true, file: { name, format: 'txt', text, count: parsed.segments.length, estimated: parsed.estimatedTimes } };
  } catch (error) {
    if (error instanceof TranscriptFileError) return { ok: false, problem: error.reason };
    throw error;
  }
}

export async function readTranscriptFile(file: File, defaultSpeaker: string): Promise<ReadTranscriptFileResult> {
  const format = transcriptFileFormat(file.name);
  if (format === null) return { ok: false, problem: 'type' };
  const { size } = file;
  if (!Number.isFinite(size) || size < 0) return { ok: false, problem: 'read' };
  if (size > TRANSCRIPT_FILE_BYTES_MAX) return { ok: false, problem: 'size' };
  // text() decodes as UTF-8 and puts a replacement character for a byte that is not: the parser refuses that (NOT_TEXT).
  let text: string;
  try {
    text = await file.text();
  } catch {
    return { ok: false, problem: 'read' };
  }
  if (typeof text !== 'string') return { ok: false, problem: 'read' };
  // The text goes in a JSON body the API reads up to 1 MB: quotes and line breaks take two bytes each, so the file's size alone is not enough.
  if (jsonBodyExceedsLimit(text)) return { ok: false, problem: 'size' };
  try {
    const parsed = parseTranscriptFile(format, text, { defaultSpeaker });
    return { ok: true, file: { name: file.name, format, text, count: parsed.segments.length, estimated: parsed.estimatedTimes } };
  } catch (error) {
    if (error instanceof TranscriptFileError) return { ok: false, problem: error.reason };
    throw error;
  }
}
