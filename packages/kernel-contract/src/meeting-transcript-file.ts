// SPDX-License-Identifier: AGPL-3.0-only
// A transcript file the recorder already has (Meetings #6177): WebVTT (.vtt, Zoom, Google Meet and Teams hosts), SubRip (.srt) and plain text (.txt) turned into transcript lines by code, with no AI.
//
// The file is untrusted text. This parser is the only thing that reads it, and a bug here is a security bug, so it follows a few fixed rules:
// - It never throws anything but TranscriptFileError, and every limit is checked before the work that the limit protects (size, then raw lines, then line length, then lines kept).
// - Text that is not well formed (a replacement character from a bad decode, a NUL, a lone surrogate) is refused, not repaired.
// - Markup is not rendered and not kept: the few tags a cue may carry (the voice tag, class, italic, bold, underline, language, ruby, a font tag and a karaoke timestamp) are removed, a voice tag names the
//   speaker, and a file that still holds a tag after that is refused. The text is decoded of the five HTML entities a cue uses only after that check, so a tag written as an entity is refused too.
// - Characters nobody sees but a reader or a model can act on (INVISIBLE_PATTERN) are removed from every line and label, the text is put in NFC, and whitespace is collapsed to one space.
// - Every number is read with a regular expression that bounds its digits, so a huge timestamp is refused (TOO_LONG) and never becomes NaN, Infinity or a negative.
// - A speaker-and-time header layout (a line of only a name and a time, the words below it, #7554) is read only when the whole file shows it, and its name passes the same checks as a "Name:" label.
// - The lines are DATA. The command that stores them marks them tainted (source `file`), and the summary run reads them through the same nonce-wrapped block as any transcript.
import { z } from 'zod';
import { INVISIBLE_PATTERN } from './invisible-chars.ts';
import { zBuiltInSummaryTemplate } from './meeting-templates.ts';
import {
  IMPORT_CONSENT_NOTICE_VERSIONS,
  KNOWN_CONSENT_NOTICE_VERSIONS,
  TRANSCRIPT_SEGMENTS_MAX,
  TRANSCRIPT_SPEAKER_MAX,
  TRANSCRIPT_TEXT_MAX,
  zConsentMethod,
  zMeetingLanguage,
  zMeetingVisibility,
  type TranscriptSegmentInput,
} from './meetings.ts';
import { zId } from './schemas.ts';

export const TRANSCRIPT_FILE_FORMATS = ['vtt', 'srt', 'txt'] as const;
export type TranscriptFileFormat = (typeof TRANSCRIPT_FILE_FORMATS)[number];

// The file's text as the browser read it. The API body is capped at 1 MB, and Vietnamese takes up to three bytes a character, so the app also refuses a file over TRANSCRIPT_FILE_BYTES_MAX before it reads it.
export const TRANSCRIPT_FILE_TEXT_MAX = 800_000;
export const TRANSCRIPT_FILE_BYTES_MAX = 800_000;
// The whole API body, the text as JSON (quotes and line breaks take two bytes), must fit the 1 MB the API reads; the app checks this before it sends.
export const TRANSCRIPT_FILE_BODY_MAX = 950_000;
export const TRANSCRIPT_FILE_LINES_MAX = 60_000;
export const TRANSCRIPT_FILE_LINE_MAX = 20_000;
// A call lasts at most a day, the bound of every transcript line (zTranscriptSegmentInput).
const SECONDS_MAX = 86_400;
// The words a person speaks in a second, for the lines of a file that has no time stamps (a .txt): the time of such a line is an estimate from its length, and the result says so.
const WORDS_PER_SECOND = 2.5;
// A speaker label read from a line's "Name: text" start is at most this long and this many words.
const LABEL_CHARS_MAX = 40;
const LABEL_WORDS_MAX = 5;

export const TRANSCRIPT_FILE_ERROR_CODES = ['EMPTY', 'TOO_LARGE', 'TOO_MANY_LINES', 'LINE_TOO_LONG', 'NOT_TEXT', 'MARKUP', 'NO_HEADER', 'TIMING', 'TOO_LONG', 'TOO_MANY_SEGMENTS', 'NO_CUES'] as const;
export type TranscriptFileErrorCode = (typeof TRANSCRIPT_FILE_ERROR_CODES)[number];

export class TranscriptFileError extends Error {
  readonly reason: TranscriptFileErrorCode;
  // The 1-based line of the file the problem is on, when there is one (never the text of the line).
  readonly line: number | null;
  constructor(reason: TranscriptFileErrorCode, line: number | null = null) {
    super(`Transcript file refused: ${reason}${line === null ? '' : ` (line ${line})`}`);
    this.name = 'TranscriptFileError';
    this.reason = reason;
    this.line = line;
  }
}

export interface ParsedTranscriptFile {
  format: TranscriptFileFormat;
  segments: TranscriptSegmentInput[];
  // At least one line has a speaker label the file gave (not the default one).
  labelled: boolean;
  // The times of some or all lines are an estimate from the length of the text (a file with no time stamps).
  estimatedTimes: boolean;
}

const DEFAULT_SPEAKER = 'Người nói';
const INVISIBLE_RE = new RegExp(INVISIBLE_PATTERN, 'gu');
// The controls that separate words (a tab, line and vertical breaks, the next line mark, the line and paragraph separators) become a space before the invisible class goes, so two words are never glued.
// The variation selectors (U+FE00 to U+FE0F, and the supplement U+E0100 to U+E01EF) are not in INVISIBLE_PATTERN because an emoji needs one, but they are a channel for text nobody sees (a run of them after a letter
// spells a hidden message), so a transcript line loses them: an emoji of a transcript may show in its plain form. The supplement is a range of code points above the BMP, a range outside the BMP needs the u flag.
const VARIATION_RE = /[\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/gu;
const SEPARATOR_RE = new RegExp('[\\t\\n\\v\\f\\r\\u0085\\u2028\\u2029]', 'g');
// h:mm:ss, mm:ss, with a . or , and up to three digits of a second. Digits are bounded so a number cannot be huge.
const TIME_RE = /^(?:(\d{1,3}):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?$/;
const ARROW_RE = /^\s*(\S+)\s+-->\s+(\S+)(?:\s.*)?$/;
// The tags a cue may carry, removed; the voice tag is read first.
const VOICE_RE = /<v(?:\.[^\s>.]{0,40}){0,8}[ \t]+([^>]{1,200})>/;
const CUE_TAG_RE = /<\/?(?:v|c|i|b|u|lang|ruby|rt|font)(?:\.[^\s>.]{0,40}){0,8}(?:[ \t][^>]{0,200})?>|<\d{1,3}:\d{2}[:.]\d{2,3}(?:\.\d{1,3})?>|\{\\[^}]{0,200}\}/g;
const MARKUP_LEFT_RE = /<[A-Za-z!/?]/;
const MARKUP_TAG_STRIP_RE = /<[A-Za-z!/?][^>]*>?/g;
const ENTITY_RE = /&(?:#0*(?:60|62|39)|#x0*(?:3c|3e|27)|lrm|rlm|nbsp|lt|gt|quot|amp);/gi;
// A line of a .txt: an optional time stamp in brackets, parentheses or bare, then the rest.
const TXT_TIME_RE = /^[[(]?((?:\d{1,3}:)?\d{1,2}:\d{2}(?:[.,]\d{1,3})?)[\])]?(?:[ \t]+[-\u2013\u2014])?[ \t]+(\S.*)$/;
const LABEL_RE = /^([^:\s][^:]{0,60}?):\s+(\S[\s\S]*)$/;
// A header line of the speaker-and-time layout (#7554): a name, then a time alone ("Lan Nguyễn  00:01:02", "Lan (00:01:02)", "Lan [1:02:03]", "Lan - 00:01:02"). The name has no colon, so the time is the last
// thing on the line; both parts are bounded.
const HEADER_RE = /^([^\s:][^:]{0,60}?)[ \t]+(?:[-\u2013\u2014][ \t]+)?[[(]?((?:\d{1,3}:)?\d{1,2}:\d{2}(?:[.,]\d{1,3})?)[\])]?$/;

function isTranscriptFileFormat(value: unknown): value is TranscriptFileFormat {
  return value === 'vtt' || value === 'srt' || value === 'txt';
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

// Hermes-safe explicit combining-mark ranges (no Unicode property-escape regexes).
function isCombiningMarkCode(code: number): boolean {
  return (
    (code >= 0x0300 && code <= 0x036f) ||
    (code >= 0x1ab0 && code <= 0x1aff) ||
    (code >= 0x1dc0 && code <= 0x1dff) ||
    (code >= 0x20d0 && code <= 0x20ff) ||
    (code >= 0xfe20 && code <= 0xfe2f)
  );
}

// Hermes-safe text well-formedness check: refuses NUL, U+FFFD, and lone UTF-16 surrogates without lookbehind regexes.
function hasBadText(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code === 0x0000 || code === 0xfffd) return true;
    if (isHighSurrogate(code)) {
      if (i + 1 >= raw.length || !isLowSurrogate(raw.charCodeAt(i + 1))) return true;
      i += 1;
    } else if (isLowSurrogate(code)) {
      return true;
    }
  }
  return false;
}

function stripLoneSurrogates(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0x0000 || code === 0xfffd) continue;
    if (isHighSurrogate(code)) {
      if (i + 1 < value.length && isLowSurrogate(value.charCodeAt(i + 1))) {
        out += value.slice(i, i + 2);
        i += 1;
      }
      continue;
    }
    if (isLowSurrogate(code)) continue;
    out += value[i] as string;
  }
  return out;
}

function seconds(value: string): number | null {
  const m = TIME_RE.exec(value);
  if (m === null) return null;
  const hours = m[1] === undefined ? 0 : Number(m[1]);
  const minutes = Number(m[2]);
  const secs = Number(m[3]);
  if (minutes > 59 || secs > 59) return null;
  const millis = m[4] === undefined ? 0 : Number(m[4].padEnd(3, '0'));
  return hours * 3600 + minutes * 60 + secs + millis / 1000;
}

function timeOf(value: string, line: number): number {
  const s = seconds(value);
  if (s === null) throw new TranscriptFileError('TIMING', line);
  if (s > SECONDS_MAX) throw new TranscriptFileError('TOO_LONG', line);
  return s;
}

// The file's text as lines, after the size, character and line limits. Leading byte order marks go.
function linesOf(raw: unknown): string[] {
  if (typeof raw !== 'string') throw new TranscriptFileError('NOT_TEXT');
  if (raw.length > TRANSCRIPT_FILE_TEXT_MAX) throw new TranscriptFileError('TOO_LARGE');
  if (hasBadText(raw)) throw new TranscriptFileError('NOT_TEXT');
  let start = 0;
  while (start < raw.length && raw.charCodeAt(start) === 0xfeff) start += 1;
  const text = start === 0 ? raw : raw.slice(start);
  if (text.trim() === '') throw new TranscriptFileError('EMPTY');
  const lines = text.split(/\r\n|\r|\n/);
  if (lines.length > TRANSCRIPT_FILE_LINES_MAX) throw new TranscriptFileError('TOO_MANY_LINES');
  for (let i = 0; i < lines.length; i += 1) if ((lines[i] as string).length > TRANSCRIPT_FILE_LINE_MAX) throw new TranscriptFileError('LINE_TOO_LONG', i + 1);
  return lines;
}

// Structural line hygiene: turns separators into spaces, strips BOMs, invisible characters, and variation selectors before matching headers or timestamps.
function cleanStructuralLine(value: string): string {
  return value.replace(SEPARATOR_RE, ' ').replace(INVISIBLE_RE, '').replace(VARIATION_RE, '').trim();
}

// One line or label as clean text: tabs to spaces, the invisible class gone, NFC, one space between words.
function clean(value: string): string {
  return value.replace(SEPARATOR_RE, ' ').replace(INVISIBLE_RE, '').replace(VARIATION_RE, '').normalize('NFC').replace(/\s+/g, ' ').trim();
}

// Single-pass HTML entity decode: handles case-insensitive named entities and numeric <, >, ' without double-decoding `&amp;lt;`.
function decodeEntities(value: string): string {
  return value.replace(ENTITY_RE, (entity) => {
    const lower = entity.toLowerCase();
    if (lower === '&lrm;' || lower === '&rlm;') return '';
    if (lower === '&nbsp;') return ' ';
    if (lower === '&quot;') return '"';
    if (lower === '&amp;') return '&';
    if (lower === '&lt;') return '<';
    if (lower === '&gt;') return '>';
    if (lower.startsWith('&#x')) {
      const code = Number.parseInt(lower.slice(3, -1), 16);
      if (code === 0x3c) return '<';
      if (code === 0x3e) return '>';
      if (code === 0x27) return "'";
      return entity;
    }
    const code = Number.parseInt(lower.slice(2, -1), 10);
    if (code === 60) return '<';
    if (code === 62) return '>';
    if (code === 39) return "'";
    return entity;
  });
}

// Adjusts a cut index <= limit so cuts never split UTF-16 surrogate pairs, combining-mark clusters, or ZWJ sequences,
// while guaranteeing strict forward progress when no clean boundary exists before limit.
function safeCutIndex(text: string, limit: number): number {
  let cut = Math.min(limit, text.length);
  while (cut > 0) {
    const prev = text.charCodeAt(cut - 1);
    if (isHighSurrogate(prev) || prev === 0x200d) {
      cut -= 1;
      continue;
    }
    if (cut < text.length) {
      const next = text.charCodeAt(cut);
      if (isCombiningMarkCode(next) || next === 0x200d) {
        cut -= 1;
        continue;
      }
    }
    break;
  }
  if (cut > 0) return cut;
  let fallback = Math.min(limit, text.length);
  if (fallback > 1 && isHighSurrogate(text.charCodeAt(fallback - 1))) fallback -= 1;
  return Math.max(1, fallback);
}

// Cuts text of any length into pieces of at most TRANSCRIPT_TEXT_MAX characters, at a space when there is one in the last fifth, never inside a surrogate pair, combining-mark cluster, or ZWJ sequence.
function pieces(text: string): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > TRANSCRIPT_TEXT_MAX) {
    let cut = rest.lastIndexOf(' ', TRANSCRIPT_TEXT_MAX);
    if (cut < TRANSCRIPT_TEXT_MAX * 0.8) cut = TRANSCRIPT_TEXT_MAX;
    cut = safeCutIndex(rest, cut);
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest !== '') out.push(rest);
  return out.filter((p) => p !== '');
}

// A speaker label cut to the length a line stores, never inside a surrogate pair, combining-mark cluster, or ZWJ sequence, and never ending in a space.
function cutLabel(label: string): string {
  if (label.length === 0) return '';
  if (label.length <= TRANSCRIPT_SPEAKER_MAX) {
    let end = label.length;
    while (end > 0 && (isHighSurrogate(label.charCodeAt(end - 1)) || label.charCodeAt(end - 1) === 0x200d)) end -= 1;
    return label.slice(0, end).trim();
  }
  return label.slice(0, safeCutIndex(label, TRANSCRIPT_SPEAKER_MAX)).trim();
}

function stripMarkupTags(value: string): string {
  let current = value;
  for (let pass = 0; pass < 4; pass += 1) {
    const next = current.replace(MARKUP_TAG_STRIP_RE, '');
    if (next === current) break;
    current = next;
  }
  return current;
}

function sanitizeDefaultSpeaker(raw: string | undefined): string {
  if (raw === undefined) return DEFAULT_SPEAKER;
  const boundedRaw = raw.length > TRANSCRIPT_FILE_LINE_MAX ? raw.slice(0, TRANSCRIPT_FILE_LINE_MAX) : raw;
  const cleaned = clean(stripLoneSurrogates(boundedRaw));
  if (cleaned === '') return DEFAULT_SPEAKER;
  let stripped = clean(stripMarkupTags(cleaned));
  if ((stripped !== cleaned && stripped.includes('<')) || MARKUP_LEFT_RE.test(stripped)) return DEFAULT_SPEAKER;
  const decoded = clean(decodeEntities(stripped));
  if (MARKUP_LEFT_RE.test(decoded)) {
    stripped = clean(stripMarkupTags(decoded));
    if (stripped.includes('<') || MARKUP_LEFT_RE.test(stripped)) return DEFAULT_SPEAKER;
  }
  const bounded = cutLabel(stripped);
  return bounded === '' ? DEFAULT_SPEAKER : bounded;
}

interface Draft {
  start: number;
  end: number | null;
  text: string;
  label: string | null;
  // The label came from a voice tag (certain), not from a "Name:" start (a guess).
  certain: boolean;
  line: number;
}

function isDigit(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 0;
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x0660 && code <= 0x0669) ||
    (code >= 0x06f0 && code <= 0x06f9) ||
    (code >= 0xff10 && code <= 0xff19)
  );
}

function isUpperLetter(ch: string): boolean {
  return ch !== ch.toLowerCase() && ch === ch.toUpperCase();
}

function isLetter(ch: string): boolean {
  if (isDigit(ch)) return false;
  if (ch.toLowerCase() !== ch.toUpperCase()) return true;
  const code = ch.codePointAt(0) ?? 0;
  return (
    (code >= 0x0590 && code <= 0x06ff) ||
    (code >= 0x0900 && code <= 0x109f) ||
    (code >= 0x3040 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af)
  );
}

// Hermes-safe equivalent of removing short capitalised abbreviations like "TS." or "Ms." without property-escape or lookbehind regexes.
function stripTitleAbbreviations(label: string): string {
  const chars = Array.from(label);
  let out = '';
  let i = 0;
  while (i < chars.length) {
    const ch = chars[i] as string;
    const prev = i > 0 ? (chars[i - 1] as string) : '';
    const prevIsWord = prev !== '' && (isLetter(prev) || isDigit(prev));
    if (!prevIsWord && isUpperLetter(ch)) {
      let j = i + 1;
      while (j < chars.length && j - i <= 3 && isLetter(chars[j] as string)) j += 1;
      if (j < chars.length && chars[j] === '.') {
        i = j + 1;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

// Whether a cleaned label can be a person's name: short, not an address, no sentence in it.
function nameOk(label: string): boolean {
  if (label === '' || label.length > LABEL_CHARS_MAX || label.split(' ').length > LABEL_WORDS_MAX) return false;
  if (/\/\/|www\./i.test(label)) return false;
  // A name may carry an abbreviation with a dot ("TS. Nguyễn Văn A", "Ms. Lan"), a sentence may not: after the short capitalised abbreviations go, no sentence mark is left.
  return !/[.!?;]/.test(stripTitleAbbreviations(label));
}

function labelParts(text: string): { label: string; text: string } | null {
  const m = LABEL_RE.exec(text);
  if (m === null) return null;
  const label = clean(m[1] as string);
  const rest = clean(m[2] as string);
  if (rest === '' || !nameOk(label)) return null;
  return { label, text: rest };
}

// The "Name: text" labels are a guess, so one is kept only when the file shows the habit: the same label on at least two lines, or a label on at least 60% of the lines.
function settle(drafts: Draft[], defaultSpeaker: string): { rows: Array<{ start: number; end: number | null; text: string; label: string }>; labelled: boolean } {
  const counts = new Map<string, number>();
  const guesses: Array<{ label: string; text: string } | null> = drafts.map((d) => (d.certain ? null : labelParts(d.text)));
  for (const g of guesses) if (g !== null) counts.set(g.label, (counts.get(g.label) ?? 0) + 1);
  const guessed = guesses.filter((g) => g !== null).length;
  const habit = drafts.length > 0 && guessed / drafts.length >= 0.6;
  let labelled = false;
  const rows = drafts.map((d, i) => {
    const g = guesses[i];
    let label = d.label ?? defaultSpeaker;
    let text = d.text;
    if (d.label !== null) labelled = true;
    else if (g !== null && g !== undefined && (habit || (counts.get(g.label) ?? 0) >= 2)) {
      label = g.label;
      text = g.text;
      labelled = true;
    }
    return { start: d.start, end: d.end, text, label: cutLabel(label) || defaultSpeaker };
  });
  return { rows, labelled };
}

function cueText(rawLines: string[], line: number): { text: string; label: string | null } {
  const joined = rawLines.join(' ');
  if (joined.length > TRANSCRIPT_FILE_LINE_MAX) throw new TranscriptFileError('LINE_TOO_LONG', line);
  const voice = VOICE_RE.exec(joined);
  // The markup check runs on the cleaned text, with the invisible characters gone and the entities not yet decoded: a tag cannot hide behind a zero-width character or a control, and an escaped tag stays text.
  const rawLabel = voice === null ? '' : clean(voice[1] as string);
  if (MARKUP_LEFT_RE.test(rawLabel)) throw new TranscriptFileError('MARKUP', line);
  const stripped = clean(joined.replace(CUE_TAG_RE, ''));
  if (MARKUP_LEFT_RE.test(stripped)) throw new TranscriptFileError('MARKUP', line);
  // Decoded, a text that still looks like a tag (an escaped `&lt;img&gt;`, or `&amp;lt;`) is refused too: no tag is stored, whether it came as one or as an entity.
  const text = clean(decodeEntities(stripped));
  const label = clean(decodeEntities(rawLabel));
  if (MARKUP_LEFT_RE.test(text) || MARKUP_LEFT_RE.test(label)) throw new TranscriptFileError('MARKUP', line);
  return { text, label: label === '' ? null : cutLabel(label) };
}

// WebVTT and SubRip: blocks split by blank lines, a block holds an optional id, the timing line and the text. Blocks with no timing line (a NOTE, a STYLE, a REGION, a stray line) are skipped.
function cueDrafts(lines: string[], vtt: boolean): Draft[] {
  let first = 0;
  if (vtt) {
    const head = cleanStructuralLine(lines[0] as string);
    if (!/^WEBVTT(?:[ \t].*)?$/.test(head)) throw new TranscriptFileError('NO_HEADER', 1);
    first = 1;
  }
  const drafts: Draft[] = [];
  let block: Array<{ text: string; line: number }> = [];
  const flush = (): void => {
    if (block.length === 0) return;
    const at = block.findIndex((b) => cleanStructuralLine(b.text).includes('-->'));
    const current = block;
    block = [];
    if (at < 0) return;
    const timing = current[at] as { text: string; line: number };
    const m = ARROW_RE.exec(cleanStructuralLine(timing.text));
    if (m === null) throw new TranscriptFileError('TIMING', timing.line);
    const start = timeOf(m[1] as string, timing.line);
    const end = timeOf(m[2] as string, timing.line);
    if (end < start) throw new TranscriptFileError('TIMING', timing.line);
    const body = current.slice(at + 1).map((b) => b.text);
    if (body.length === 0) return;
    const { text, label } = cueText(body, timing.line);
    if (text === '') return;
    drafts.push({ start, end, text, label, certain: label !== null, line: timing.line });
  };
  for (let i = first; i < lines.length; i += 1) {
    const raw = lines[i] as string;
    if (clean(raw) === '') flush();
    else block.push({ text: raw, line: i + 1 });
  }
  flush();
  return drafts;
}

function estimate(text: string): number {
  return Math.max(1, Math.ceil(text.split(' ').length / WORDS_PER_SECOND));
}

// The speaker-and-time header layout (#7554): a line of only a name and a time starts a turn, and the lines below it up to the next header are what was said. It is read as this layout only when the whole file
// shows it, so a sentence that happens to end in a time ("Họp lúc 10:30") never becomes a header: the first line is a header, there are at least two headers, each has words below it, the times never go back
// and a name comes twice. Anything else answers null and the file is read line by line as before. The name is a certain label (the file said it), the times are the file's own.
function headerDrafts(lines: string[]): Draft[] | null {
  const heads: Array<{ line: number; label: string; start: number; body: Array<{ text: string; line: number }> }> = [];
  for (let i = 0; i < lines.length; i += 1) {
    const raw = (lines[i] as string).replace(SEPARATOR_RE, ' ').trim();
    const structural = cleanStructuralLine(lines[i] as string);
    if (structural === '') continue;
    const m = HEADER_RE.exec(structural);
    const label = m === null ? '' : clean((m[1] as string).replace(/\s*[-\u2013\u2014]$/, ''));
    const at = m === null ? null : seconds(m[2] as string);
    // A time over a day is refused below, once the file is known to be this layout (a sentence that ends in one is not a header).
    if (m !== null && at !== null && nameOk(label)) {
      heads.push({ line: i + 1, label, start: at, body: [] });
    } else {
      const last = heads[heads.length - 1];
      if (last === undefined) return null;
      last.body.push({ text: raw, line: i + 1 });
    }
  }
  if (heads.length < 2 || heads.some((h) => h.body.length === 0)) return null;
  const names = new Map<string, number>();
  for (let i = 0; i < heads.length; i += 1) {
    const h = heads[i] as { label: string; start: number };
    if (i > 0 && h.start < (heads[i - 1] as { start: number }).start) return null;
    names.set(h.label, (names.get(h.label) ?? 0) + 1);
  }
  if (![...names.values()].some((n) => n >= 2)) return null;
  const drafts: Draft[] = [];
  for (const h of heads) {
    // The name is the file's text like any other: a tag in it is refused as in a "Name:" label and a voice tag. An entity cannot be in it (`nameOk` refuses a `;`), so it is not decoded.
    if (MARKUP_LEFT_RE.test(h.label)) throw new TranscriptFileError('MARKUP', h.line);
    // The lines of a turn joined are held to the cap of one line, as a cue's text is (`cueText`), before any work on them.
    const joined = h.body.map((b) => b.text).join(' ');
    if (joined.length > TRANSCRIPT_FILE_LINE_MAX) throw new TranscriptFileError('LINE_TOO_LONG', h.line);
    const cleaned = clean(joined);
    if (MARKUP_LEFT_RE.test(cleaned)) throw new TranscriptFileError('MARKUP', (h.body.find((b) => MARKUP_LEFT_RE.test(clean(b.text))) ?? { line: h.line + 1 }).line);
    const text = clean(decodeEntities(cleaned));
    if (MARKUP_LEFT_RE.test(text)) throw new TranscriptFileError('MARKUP', (h.body.find((b) => MARKUP_LEFT_RE.test(clean(decodeEntities(clean(b.text))))) ?? { line: h.line + 1 }).line);
    if (text === '') continue;
    if (h.start > SECONDS_MAX) throw new TranscriptFileError('TOO_LONG', h.line);
    drafts.push({ start: h.start, end: null, text, label: h.label, certain: true, line: h.line });
  }
  return drafts;
}

// Plain text: one line is one turn, an optional time stamp first ("[00:01:02] ", "00:01:02 - ") and an optional "Name:" after it. A line with no time stamp starts where the line before ends, by an estimate from its length.
function txtDrafts(lines: string[]): { drafts: Draft[]; estimated: boolean } {
  const drafts: Draft[] = [];
  let estimated = false;
  let cursor = 0;
  for (let i = 0; i < lines.length; i += 1) {
    // Strip structural invisibles and turn separators into spaces first, so a leading BOM/ZWSP or control never hides a timestamp.
    const raw = cleanStructuralLine(lines[i] as string);
    if (raw === '') continue;
    const m = TXT_TIME_RE.exec(raw);
    let start: number | null = null;
    let body = raw;
    if (m !== null && seconds(m[1] as string) !== null) {
      start = timeOf(m[1] as string, i + 1);
      body = m[2] as string;
    }
    const cleaned = clean(body);
    if (MARKUP_LEFT_RE.test(cleaned)) throw new TranscriptFileError('MARKUP', i + 1);
    const text = clean(decodeEntities(cleaned));
    if (MARKUP_LEFT_RE.test(text)) throw new TranscriptFileError('MARKUP', i + 1);
    if (text === '') continue;
    if (start === null) {
      start = cursor;
      estimated = true;
    }
    if (start > SECONDS_MAX) throw new TranscriptFileError('TOO_LONG', i + 1);
    drafts.push({ start, end: null, text, label: null, certain: false, line: i + 1 });
    cursor = start + estimate(text);
  }
  return { drafts, estimated };
}

// The finished lines: the end of a line with no end of its own is the start of the next later line, else its start plus its estimated length, and never past a day.
export function parseTranscriptFile(format: TranscriptFileFormat, raw: string, options: { defaultSpeaker?: string | undefined } = {}): ParsedTranscriptFile {
  if (!isTranscriptFileFormat(format)) throw new TranscriptFileError('NOT_TEXT');
  let rawDefaultSpeaker: string | undefined;
  if (options !== undefined) {
    if (options === null || typeof options !== 'object') throw new TranscriptFileError('NOT_TEXT');
    let candidate: unknown;
    try {
      if (Array.isArray(options)) throw new TranscriptFileError('NOT_TEXT');
      candidate = (options as { defaultSpeaker?: unknown }).defaultSpeaker;
    } catch (error) {
      if (error instanceof TranscriptFileError) throw error;
      throw new TranscriptFileError('NOT_TEXT');
    }
    if (candidate !== undefined) {
      if (typeof candidate !== 'string') throw new TranscriptFileError('NOT_TEXT');
      rawDefaultSpeaker = candidate;
    }
  }
  const defaultSpeaker = sanitizeDefaultSpeaker(rawDefaultSpeaker);
  const lines = linesOf(raw);
  let drafts: Draft[];
  let estimatedTimes = false;
  if (format === 'txt') {
    const headed = headerDrafts(lines);
    if (headed !== null) {
      drafts = headed;
    } else {
      const t = txtDrafts(lines);
      drafts = t.drafts;
      estimatedTimes = t.estimated;
    }
  } else {
    drafts = cueDrafts(lines, format === 'vtt');
  }
  if (drafts.length === 0) throw new TranscriptFileError('NO_CUES');
  const { rows, labelled } = settle(drafts, defaultSpeaker);
  const order = rows.map((_, i) => i).sort((a, b) => (rows[a] as { start: number }).start - (rows[b] as { start: number }).start || a - b);
  const segments: TranscriptSegmentInput[] = [];
  for (let k = 0; k < order.length; k += 1) {
    const row = rows[order[k] as number] as { start: number; end: number | null; text: string; label: string };
    const nextStart = k + 1 < order.length ? (rows[order[k + 1] as number] as { start: number }).start : null;
    let end = row.end;
    if (end === null) {
      const guess = row.start + estimate(row.text);
      end = nextStart !== null && nextStart > row.start ? Math.min(guess, nextStart) : guess;
    }
    end = Math.min(Math.max(end, row.start), SECONDS_MAX);
    for (const text of pieces(row.text)) {
      segments.push({ startSeconds: Math.round(row.start * 1000) / 1000, endSeconds: Math.round(end * 1000) / 1000, speakerLabel: row.label, text });
      if (segments.length > TRANSCRIPT_SEGMENTS_MAX) throw new TranscriptFileError('TOO_MANY_SEGMENTS');
    }
  }
  if (segments.length === 0) throw new TranscriptFileError('NO_CUES');
  return { format, segments, labelled, estimatedTimes };
}

// The click on "Nhập tệp chép lời" (Meetings #6177): one command makes the meeting with its consent record and stores the lines the parser read. The consent step is the upload's own (a live recording method and the
// notice text the screen showed; the platform's own notice is for meetings.import.start alone), confirmed by the person. The file itself is never stored: only the lines, tainted, `source` `file`.
export const zMeetingTranscriptFileImport = z.strictObject({
  // Absent: the app's own words for an imported transcript.
  title: z.string().trim().min(1).max(200).optional(),
  language: zMeetingLanguage.default('vi'),
  visibility: zMeetingVisibility.default('attendees'),
  readerUserIds: z.array(zId).max(200).optional(),
  summaryTemplate: zBuiltInSummaryTemplate.default('general'),
  consentMethod: zConsentMethod.exclude(['platform_notice']),
  consentNoticeVersion: z.string().max(20).refine((v) => !IMPORT_CONSENT_NOTICE_VERSIONS.includes(v) && KNOWN_CONSENT_NOTICE_VERSIONS.includes(v), 'Unknown notice version').optional(),
  consentConfirmed: z.literal(true),
  format: z.enum(TRANSCRIPT_FILE_FORMATS),
  text: z.string().min(1).max(TRANSCRIPT_FILE_TEXT_MAX),
  // When the call began, if the person knows (a date they picked): never in the future, never more than ten years back. Absent: now.
  startedAt: z.iso.datetime({ offset: true }).optional(),
});
export type MeetingTranscriptFileImport = z.infer<typeof zMeetingTranscriptFileImport>;

// The call of the API: the same input, and the caller's own key for a repeat of the call (a double click or an answer that was lost makes one meeting, not two). The key is the runtime's, never part of the command's input.
export const zMeetingTranscriptFileImportCall = zMeetingTranscriptFileImport.extend({ idempotencyKey: zId.optional() });
export type MeetingTranscriptFileImportCall = z.infer<typeof zMeetingTranscriptFileImportCall>;

export const zMeetingTranscriptFileImported = z.strictObject({
  meetingId: zId,
  stored: z.number().int().min(0),
  labelled: z.boolean(),
  estimatedTimes: z.boolean(),
});
export type MeetingTranscriptFileImported = z.infer<typeof zMeetingTranscriptFileImported>;

// The click on "Thêm tệp chép lời" on a meeting that already exists (Meetings #7678, a remainder of #6177): the recorder's file is parsed by the same parser and its lines become the meeting's draft, tainted,
// `source` `file`. The meeting keeps its own consent record, language, visibility and retention, so none of them is asked again. The answer is the import's own.
export const zMeetingTranscriptAttach = z.strictObject({
  meetingId: zId,
  format: z.enum(TRANSCRIPT_FILE_FORMATS),
  text: z.string().min(1).max(TRANSCRIPT_FILE_TEXT_MAX),
});
export type MeetingTranscriptAttach = z.infer<typeof zMeetingTranscriptAttach>;
