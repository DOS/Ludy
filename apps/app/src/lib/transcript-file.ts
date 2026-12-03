// SPDX-License-Identifier: AGPL-3.0-only
// The transcript file a recorder picks in the new meeting form (Meetings #6177): checked here with the contract's own parser before it is sent, so the person reads what is wrong (or how many lines were found) at once.
// The server parses the same text again and is the one that decides; nothing here is trusted.
import { TRANSCRIPT_FILE_BODY_MAX, TRANSCRIPT_FILE_BYTES_MAX, TranscriptFileError, parseTranscriptFile, type TranscriptFileErrorCode, type TranscriptFileFormat } from '@ludy/kernel-contract';

export type TranscriptFileProblem = 'type' | 'size' | 'read' | TranscriptFileErrorCode;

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

// A meeting name from a file name: the name without its extension and without the underscores and dashes a tool puts between words.
export function titleFromFileName(name: string): string {
  return name
    .replace(/\.(vtt|srt|txt)$/i, '')
    .replace(/[_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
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
