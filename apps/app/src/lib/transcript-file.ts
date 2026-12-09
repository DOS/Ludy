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

// The format a file name says, or null for a name that says none of the three.
export function transcriptFileFormat(name: string): TranscriptFileFormat | null {
  const m = /\.(vtt|srt|txt)$/i.exec(name.trim());
  return m === null ? null : (m[1]?.toLowerCase() as TranscriptFileFormat);
}

// Whether a picked file should go through the server-side .docx / .pdf extraction relay (#7688).
export function needsServerTranscriptExtract(name: string): boolean {
  return /\.(docx|pdf)$/i.test(name.trim());
}

// Whether a picked file is a .docx transcript (kept for compatibility with Slice 1 callers).
export function isDocxTranscriptFile(name: string): boolean {
  return /\.docx$/i.test(name.trim());
}

// Fast client-side refusal for unsupported document extensions before hitting the network.
export function unsupportedDocumentProblem(name: string): TranscriptExtractErrorCode | null {
  const lower = name.trim().toLowerCase();
  if (lower.endsWith('.docm') || lower.endsWith('.dotm') || lower.endsWith('.doc')) {
    return 'TRANSCRIPT_EXTRACT_MACRO_OR_OLD';
  }
  return null;
}

// Validates a .docx or .pdf file's size on the client before uploading.
export function checkDocxTranscriptSize(file: File): TranscriptExtractErrorCode | null {
  if (file.size === 0) return 'TRANSCRIPT_EXTRACT_NO_FILE';
  if (file.size > TRANSCRIPT_EXTRACT_MAX_BYTES) return 'TRANSCRIPT_EXTRACT_TOO_LARGE';
  return null;
}

// Maps an error thrown by extractMeetingTranscriptDocx to a closed problem key.
export function transcriptExtractProblemOf(error: unknown): TranscriptFileProblem {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string') {
    if ((TRANSCRIPT_EXTRACT_ERROR_CODES as readonly string[]).includes(code)) {
      return code as TranscriptExtractErrorCode;
    }
    if (code === 'RATE_LIMITED') return 'RATE_LIMITED';
    if (code === 'TRANSCRIPT_EXTRACT_TIMEOUT') return 'TRANSCRIPT_EXTRACT_TIMEOUT';
  }
  return 'TRANSCRIPT_EXTRACT_FAILED';
}

// A meeting name from a file name: the name without its extension and without the underscores and dashes a tool puts between words.
export function titleFromFileName(name: string): string {
  return name
    .replace(/\.(vtt|srt|txt|docx|pdf)$/i, '')
    .replace(/[_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

// Parses plain text returned by the .docx extractor through the same txt parser and body cap as .txt uploads.
export function parseExtractedTranscriptText(name: string, text: string, defaultSpeaker: string): ReadTranscriptFileResult {
  if (new TextEncoder().encode(JSON.stringify(text)).byteLength > TRANSCRIPT_FILE_BODY_MAX) {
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
  if (file.size > TRANSCRIPT_FILE_BYTES_MAX) return { ok: false, problem: 'size' };
  // text() decodes as UTF-8 and puts a replacement character for a byte that is not: the parser refuses that (NOT_TEXT).
  const text = await file.text();
  // The text goes in a JSON body the API reads up to 1 MB: quotes and line breaks take two bytes each, so the file's size alone is not enough.
  if (new TextEncoder().encode(JSON.stringify(text)).byteLength > TRANSCRIPT_FILE_BODY_MAX) return { ok: false, problem: 'size' };
  try {
    const parsed = parseTranscriptFile(format, text, { defaultSpeaker });
    return { ok: true, file: { name: file.name, format, text, count: parsed.segments.length, estimated: parsed.estimatedTimes } };
  } catch (error) {
    if (error instanceof TranscriptFileError) return { ok: false, problem: error.reason };
    throw error;
  }
}
