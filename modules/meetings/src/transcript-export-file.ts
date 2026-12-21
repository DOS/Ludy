// SPDX-License-Identifier: AGPL-3.0-only
// The files of a transcript export (#4817): plain text, SRT and Word, made from lines already read under the caller's row security. Pure functions: no database, no clock. A line's text and speaker are
// untrusted (a person or a model wrote them): hidden and bidirectional characters are removed, a line break inside a line becomes a space (an SRT cue ends at an empty line, so a cue text can hold none),
// and a line with no text left makes no entry.
import { INVISIBLE_PATTERN, TRANSCRIPT_EXPORT_NAME_MAX, type TranscriptExportFormat } from '@ludy/kernel-contract';
import { buildDocx, paragraph, run, text as wordText, wordDocument } from './minutes-docx-file.ts';

export interface ExportLine {
  startSeconds: number;
  endSeconds: number;
  speakerLabel: string;
  text: string;
}

const HIDDEN = new RegExp(INVISIBLE_PATTERN, 'gu');
// A lone surrogate (half of a pair) cannot be written as UTF-8: Buffer would turn it into U+FFFD, so it is dropped.
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/gu;

/** One line as the file may hold it: a break or tab is a space, no other hidden character, no lone surrogate, whitespace runs one space. */
export function cleanLine(raw: string): string {
  return raw
    .replace(/[\r\n\t\v\f\u0085\u2028\u2029]+/gu, ' ')
    .replace(HIDDEN, '')
    .replace(LONE_SURROGATE, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

const pad = (n: number, width = 2): string => String(n).padStart(width, '0');

// Cap seconds below Number.MAX_SAFE_INTEGER / 1000 so ms scaling and the +2s cue fallback never overflow to Infinity or lose precision.
const MAX_SAFE_SECONDS = Math.floor(Number.MAX_SAFE_INTEGER / 1000);
const MAX_SAFE_START_SECONDS = MAX_SAFE_SECONDS - 2;
const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const FILENAME_FALLBACK = 'cuộc họp';

const safeSeconds = (seconds: number, max = MAX_SAFE_SECONDS): number => {
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > max) return 0;
  return seconds;
};

/** Validates a strict Gregorian YYYY-MM-DD calendar date (0001-01-01..9999-12-31). */
export function parseIsoDay(raw: string): { year: string; month: string; day: string; iso: string } | null {
  const match = ISO_DAY.exec(raw);
  if (!match) return null;
  const yearStr = match[1] as string;
  const monthStr = match[2] as string;
  const dayStr = match[3] as string;
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, day);
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
    return null;
  }
  return { year: yearStr, month: monthStr, day: dayStr, iso: `${yearStr}-${monthStr}-${dayStr}` };
}

/** "HH:MM:SS" for plain text. */
export function clockText(seconds: number): string {
  const total = Math.floor(safeSeconds(seconds));
  return `${pad(Math.floor(total / 3600), 2)}:${pad(Math.floor((total % 3600) / 60))}:${pad(total % 60)}`;
}

const wholeMs = (seconds: number): number => Math.floor(safeSeconds(seconds) * 1000 + 1e-6);

/** "HH:MM:SS,mmm" as SRT writes a time (cut, not rounded, so it agrees with the plain text's clock). */
export function srtTime(seconds: number): string {
  const ms = wholeMs(seconds);
  return `${pad(Math.floor(ms / 3_600_000))}:${pad(Math.floor((ms % 3_600_000) / 60_000))}:${pad(Math.floor((ms % 60_000) / 1000))},${pad(ms % 1000, 3)}`;
}

interface CleanLine {
  start: number;
  end: number;
  who: string;
  text: string;
}

function cleaned(lines: readonly ExportLine[]): CleanLine[] {
  const out: CleanLine[] = [];
  for (const line of lines) {
    const text = cleanLine(line.text);
    if (text === '') continue;
    // Clamp start to >= 0 before computing end so negative or non-finite timestamps never collapse into zero-duration SRT cues.
    const start = safeSeconds(line.startSeconds, MAX_SAFE_START_SECONDS);
    const rawEnd = safeSeconds(line.endSeconds);
    // A cue never ends before it starts: a line with no usable end is shown for two seconds.
    const end = wholeMs(rawEnd) > wholeMs(start) ? rawEnd : start + 2;
    out.push({ start, end, who: cleanLine(line.speakerLabel), text });
  }
  return out;
}

/** The number of lines that make an entry (the ones with some text). */
export function exportableCount(lines: readonly ExportLine[]): number {
  let count = 0;
  for (const line of lines) {
    if (cleanLine(line.text) !== '') count += 1;
  }
  return count;
}

function renderText(entries: readonly CleanLine[]): string {
  return entries.map((l) => `[${clockText(l.start)}] ${l.who === '' ? '' : `${l.who}: `}${l.text}\n`).join('');
}

function renderSrt(entries: readonly CleanLine[]): string {
  return entries
    .map((l, i) => `${i + 1}\n${srtTime(l.start)} --> ${srtTime(l.end)}\n${l.who === '' ? '' : `${l.who}: `}${l.text}\n\n`)
    .join('');
}

function renderDocx(entries: readonly CleanLine[], meta: { title: string; day: string }): Uint8Array {
  const parsedDay = parseIsoDay(meta.day);
  const body = [
    wordText('BẢN GHI LỜI CUỘC HỌP', { bold: true, size: 30 }, { align: 'center', before: 120, after: 40 }),
    wordText(cleanLine(meta.title), { bold: true }, { align: 'center', after: parsedDay ? 40 : 200 }),
    ...(parsedDay ? [wordText(`Ngày ${parsedDay.day}/${parsedDay.month}/${parsedDay.year}`, { italic: true }, { align: 'center', after: 200 })] : []),
    ...entries.map((l) => paragraph(run(`[${clockText(l.start)}] ${l.who === '' ? '' : `${l.who}: `}`, { bold: true }) + run(l.text), { after: 60 })),
    paragraph(''),
  ].join('');
  return buildDocx(wordDocument(body));
}

function renderFile(format: TranscriptExportFormat, entries: readonly CleanLine[], meta: { title: string; day: string }): Uint8Array {
  if (format === 'docx') return renderDocx(entries, meta);
  return new TextEncoder().encode(format === 'txt' ? renderText(entries) : renderSrt(entries));
}

/** Plain text: one entry per line, "[HH:MM:SS] Speaker: text". A line break ends each entry, and the file ends with one. */
export function transcriptText(lines: readonly ExportLine[]): string {
  return renderText(cleaned(lines));
}

/** SRT: numbered cues from 1, "HH:MM:SS,mmm --> HH:MM:SS,mmm", then "Speaker: text", a blank line after each. */
export function transcriptSrt(lines: readonly ExportLine[]): string {
  return renderSrt(cleaned(lines));
}

/**
 * The Word file of the transcript, on the writer of the minutes (#4774): a heading, the meeting's title and day, then one paragraph for each line ("[HH:MM:SS] Speaker:" in bold, then the text). The
 * same cleaning as the other formats comes first (and the writer drops what XML cannot hold and escapes the rest), so what a person or a model wrote cannot reach the markup.
 */
export function transcriptDocx(lines: readonly ExportLine[], meta: { title: string; day: string }): Uint8Array {
  return renderDocx(cleaned(lines), meta);
}

/** The file of a format, as bytes: plain text and SRT are UTF-8, the Word file is the zip of its parts. */
export function transcriptFile(format: TranscriptExportFormat, lines: readonly ExportLine[], meta: { title: string; day: string }): Uint8Array {
  return renderFile(format, cleaned(lines), meta);
}

/** Cleans lines once and builds the export bytes and exact line count, or returns null when no exportable line remains. */
export function renderTranscriptExport(
  format: TranscriptExportFormat,
  lines: readonly ExportLine[],
  meta: { title: string; day: string },
): { bytes: Uint8Array; lines: number } | null {
  const entries = cleaned(lines);
  if (entries.length === 0) return null;
  return {
    bytes: renderFile(format, entries, meta),
    lines: entries.length,
  };
}

/**
 * The file name: "Bản ghi - <title> - <YYYY-MM-DD>.<ext>", the title cut to fit and stripped of what a file name cannot hold on Windows, macOS or Linux (path separators, : * ? " < > |, controls,
 * the invisible characters), a title with nothing left named "cuộc họp". The budget is in UTF-16 units (including the extension, within TRANSCRIPT_EXPORT_NAME_MAX) and a character is never cut in two.
 */
export function transcriptFilename(title: string, day: string, format: TranscriptExportFormat): string {
  const safeFormat: TranscriptExportFormat = format === 'txt' || format === 'srt' || format === 'docx' ? format : 'txt';
  const safeDay = parseIsoDay(day)?.iso ?? '0000-00-00';
  const clean = cleanLine(title)
    .replace(/[\\/:*?"<>|]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/gu, '');
  const budget = Math.max(0, TRANSCRIPT_EXPORT_NAME_MAX - `Bản ghi -  - ${safeDay}.${safeFormat}`.length);
  let cut = '';
  for (const ch of Array.from(clean === '' ? FILENAME_FALLBACK : clean)) {
    if (cut.length + ch.length > budget) break;
    cut += ch;
  }
  const trimmed = cut.replace(/^[.\s]+|[.\s]+$/gu, '');
  const finalTitle = trimmed === '' ? FILENAME_FALLBACK : trimmed;
  return `Bản ghi - ${finalTitle} - ${safeDay}.${safeFormat}`;
}
