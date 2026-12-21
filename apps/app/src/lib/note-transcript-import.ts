// SPDX-License-Identifier: AGPL-3.0-only
// Client-side O(n) meeting transcript parser (.vtt / .srt / raw speaker-prefixed text), file validation,
// 0ms deterministic note/action-item extractor with date provenance, Markdown formatter, and idempotency helpers
// for Wave 23 Slice 3 (#9410, Refs #9407). Zero HTML sinks, zero backtracking regexes.
import {
  NOTE_BODY_MAX,
  NOTE_TITLE_MAX,
  NOTE_TRANSCRIPT_ACTION_ITEMS_MAX,
  NOTE_TRANSCRIPT_ACTION_TITLE_MAX,
  NOTE_TRANSCRIPT_BULLETS_MAX,
  NOTE_TRANSCRIPT_BULLET_CHARS_MAX,
  NOTE_TRANSCRIPT_DECISIONS_MAX,
  NOTE_TRANSCRIPT_MAX_BYTES,
  NOTE_TRANSCRIPT_MAX_CHARS,
  NOTE_TRANSCRIPT_SPEAKERS_MAX,
  NOTE_TRANSCRIPT_SPEAKER_CHARS_MAX,
  NOTE_TRANSCRIPT_SUMMARY_CHARS_MAX,
  isRealCalendarDate,
  type NoteTranscriptActionItemProposal,
  type NoteTranscriptDetectedFormat,
  type NoteTranscriptProposal,
  type NoteTranscriptSourceFormat,
} from '@ludy/kernel-contract';

export type TranscriptLanguage = 'vi' | 'en';

export type TranscriptFileValidationErrorCode =
  | 'UNSUPPORTED_TYPE'
  | 'EMPTY_FILE'
  | 'FILE_TOO_LARGE'
  | 'INVALID_ENCODING';

export class TranscriptFileValidationError extends Error {
  readonly code: TranscriptFileValidationErrorCode;

  constructor(code: TranscriptFileValidationErrorCode, message: string) {
    super(message);
    this.name = 'TranscriptFileValidationError';
    this.code = code;
  }
}

export interface ParsedTranscriptUtterance {
  speaker: string | null;
  text: string;
}

export interface ParsedTranscriptResult {
  detectedFormat: NoteTranscriptDetectedFormat;
  speakers: string[];
  utterances: ParsedTranscriptUtterance[];
  plainText: string;
  truncated: boolean;
}

const MAX_UTTERANCES = 1_200;
const INVISIBLE_FORMAT_RE = /[\u115F\u1160\u180B-\u180D\u2800\u3164\uFFA0\p{Cf}\p{Co}\p{Cn}\u{E0000}-\u{E007F}]|\u034F/gu;
const ALLOWED_TRANSCRIPT_EXTENSIONS = new Set(['vtt', 'srt', 'txt']);
const DANGEROUS_TAG_NAMES = ['script', 'style', 'iframe', 'object', 'embed', 'svg'] as const;
const NAMED_HTML_ENTITIES = new Map<string, string>([
  ['nbsp', ' '],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
  ['amp', '&'],
]);
const NUMERIC_HTML_ENTITIES = new Map<number, string>([
  [34, '"'],
  [38, '&'],
  [39, "'"],
  [60, '<'],
  [62, '>'],
  [160, ' '],
]);
const HTML_ENTITY_RE = /&(?:#(\d{1,12})|#[xX]([0-9a-fA-F]{1,12})|([a-zA-Z]{2,8}));/g;
const UTF8_ENCODER = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

const DECISION_COLON_RE = /(?:^|[^a-z0-9])(?:chot|decision|conclusion):/;
const DECISION_PHRASE_RE =
  /(?:^|[^a-z0-9])(?:quyet dinh|ket luan|da chot|chot phuong an|chot ke hoach|chot lich|chot trien khai|thong nhat|dong y|agreed|decided|we will|chung ta se)(?=[^a-z0-9]|$)/;

const ACTION_PREFIX_RE =
  /^(?:[-*+]\s*(?:\[\s\]\s*)?)?(?:action(?:\s+item)?s?|to-?dos?|next\s+steps?|tasks?|việc\s+cần\s+làm|hành\s+động|đầu\s+việc|cần\s+làm|giao\s+việc)\s*:\s*(.+)$/iu;

const ACTION_SIGNALS_VI_RE =
  /(?:^|[^a-z0-9])(?:se|can|phai|phu trach|nho|ban giao|gui|hoan thanh|hoan tat|cap nhat|kiem tra|chuan bi|lien he|dat lich|xu ly|bao cao)(?=[^a-z0-9]|$)/;
const ACTION_SIGNALS_EN_RE =
  /(?:^|[^a-z0-9])(?:will|i'll|we'll|need to|needs to|follow up|action item|send|prepare|update|check|review|schedule|share|finalize|create)(?=[^a-z0-9]|$)/;

const WEEKDAY_DETECTOR: ReadonlyArray<{ weekday: number; re: RegExp }> = [
  { weekday: 0, re: /(?:^|[^a-z0-9])(chu nhat|sunday)(?=[^a-z0-9]|$)/g },
  { weekday: 1, re: /(?:^|[^a-z0-9])(thu 2|thu hai|t2|monday)(?=[^a-z0-9]|$)/g },
  { weekday: 2, re: /(?:^|[^a-z0-9])(thu 3|thu ba|t3|tuesday)(?=[^a-z0-9]|$)/g },
  { weekday: 3, re: /(?:^|[^a-z0-9])(thu 4|thu tu|t4|wednesday)(?=[^a-z0-9]|$)/g },
  { weekday: 4, re: /(?:^|[^a-z0-9])(thu 5|thu nam|t5|thursday)(?=[^a-z0-9]|$)/g },
  { weekday: 5, re: /(?:^|[^a-z0-9])(thu 6|thu sau|t6|friday)(?=[^a-z0-9]|$)/g },
  { weekday: 6, re: /(?:^|[^a-z0-9])(thu 7|thu bay|t7|saturday)(?=[^a-z0-9]|$)/g },
];

const ISO_DATE_RE = /(?:^|[^\d/-])(\d{4})([/-])(\d{1,2})\2(\d{1,2})(?!(?:\d|[/-]\d))/g;
const DMY_DATE_RE = /(?:^|[^\d/-])(\d{1,2})([/-])(\d{1,2})(?:\2((?:\d{4})|(?:\d{2})))?(?!(?:\d|[/-]\d))/g;
const VI_DATE_RE = /(?:^|[^\d])(\d{1,2})\s+thang\s+(\d{1,2})(?:(?:\s+nam\s+|\/)(\d{4}))?(?!(?:\d|[/-]\d|\s+nam\s+\d))/g;
const END_OF_MONTH_RE = /(?:^|[^a-z0-9])(cuoi thang|end of (?:this |next |the )?month)(?=[^a-z0-9]|$)/g;
const CUOI_THANG_NUM_MONTH_RE = /^\s+(\d{1,2})(?:(?:\s+nam\s+|\/)(\d{4}))?(?!(?:\d|[/-]\d|\s+nam\s+\d))/;
const CUOI_THANG_BAD_NUM_RE = /^\s+\d+/;
const CUOI_THANG_THIS_RE = /^\s+(?:nay|sau\s+khi)(?=[^a-z0-9]|$)/;
const CUOI_THANG_NEXT_RE = /^\s+(?:sau|toi)(?=[^a-z0-9]|$)/;
const CUOI_THANG_OTHER_QUAL_RE =
  /^\s+(?:truoc|qua|gieng|mot|hai|ba|tu|bon|nam|bay|tam|chin|muoi|chap)(?=[^a-z0-9]|$)/;

function foldAscii(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, (ch) => (ch === 'Đ' ? 'D' : 'd'))
    .toLowerCase();
}

function toLowerAscii(raw: string): string {
  let out = '';
  let chunkStart = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0x41 && code <= 0x5a) {
      out += raw.slice(chunkStart, i) + String.fromCharCode(code + 32);
      chunkStart = i + 1;
    }
  }
  if (chunkStart === 0) return raw;
  return out + raw.slice(chunkStart);
}

function sliceSurrogateSafe(raw: string, maxLength: number): string {
  if (maxLength <= 0) return '';
  if (raw.length <= maxLength) return raw;
  let end = maxLength;
  const lastCode = raw.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return raw.slice(0, end);
}

function stripControlsAndInvisible(raw: string): string {
  const withoutInvisible = raw.replace(INVISIBLE_FORMAT_RE, '');
  let out = '';
  for (let i = 0; i < withoutInvisible.length; i += 1) {
    const code = withoutInvisible.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = withoutInvisible.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += withoutInvisible[i]! + withoutInvisible[i + 1]!;
        i += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      out += withoutInvisible[i]!;
      continue;
    }
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      out += ' ';
      continue;
    }
    out += code === 0x2014 ? ' ' : withoutInvisible[i]!;
  }
  return out.normalize('NFC');
}

function collapseSpaces(raw: string): string {
  let out = '';
  let inSpace = false;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0b || code === 0x0c) {
      if (!inSpace && out.length > 0) {
        out += ' ';
        inSpace = true;
      }
    } else {
      out += raw[i]!;
      inSpace = false;
    }
  }
  return inSpace ? out.slice(0, -1) : out;
}

function clipText(raw: string, maxChars: number): string {
  const trimmed = raw.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return sliceSurrogateSafe(trimmed, maxChars).trimEnd();
}

function decodeHtmlEntities(raw: string): string {
  if (!raw.includes('&')) return raw;
  return raw.replace(
    HTML_ENTITY_RE,
    (match, dec: string | undefined, hex: string | undefined, name: string | undefined) => {
      if (dec !== undefined) {
        const code = Number.parseInt(dec, 10);
        return NUMERIC_HTML_ENTITIES.get(code) ?? match;
      }
      if (hex !== undefined) {
        const code = Number.parseInt(hex, 16);
        return NUMERIC_HTML_ENTITIES.get(code) ?? match;
      }
      if (name !== undefined) {
        return NAMED_HTML_ENTITIES.get(toLowerAscii(name)) ?? match;
      }
      return match;
    },
  );
}

function stripDangerousTagBlocks(raw: string): string {
  let current = raw;
  for (const tag of DANGEROUS_TAG_NAMES) {
    const openNeedle = `<${tag}`;
    const closeNeedle = `</${tag}`;
    const lower = toLowerAscii(current);
    let out = '';
    let pos = 0;
    while (pos < current.length) {
      const idx = lower.indexOf(openNeedle, pos);
      if (idx < 0) {
        out += current.slice(pos);
        break;
      }
      const nextCh = lower[idx + openNeedle.length];
      if (nextCh !== undefined && !/[\s>/]/.test(nextCh)) {
        out += current.slice(pos, idx + openNeedle.length);
        pos = idx + openNeedle.length;
        continue;
      }
      out += current.slice(pos, idx);
      let searchClose = idx + openNeedle.length;
      let endTag = -1;
      while (searchClose < current.length) {
        const candidate = lower.indexOf(closeNeedle, searchClose);
        if (candidate < 0) break;
        const afterClose = lower[candidate + closeNeedle.length];
        if (afterClose === undefined || /[\s>/]/.test(afterClose)) {
          endTag = candidate;
          break;
        }
        searchClose = candidate + closeNeedle.length;
      }
      if (endTag < 0) {
        pos = current.length;
        break;
      }
      const closeGt = current.indexOf('>', endTag + closeNeedle.length);
      pos = closeGt >= 0 ? closeGt + 1 : current.length;
      out += ' ';
    }
    current = out;
  }
  return current;
}

function isDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= '0' && ch <= '9';
}

function isAsciiDigits(raw: string): boolean {
  if (raw.length === 0 || raw.length > 10) return false;
  for (let i = 0; i < raw.length; i += 1) {
    if (!isDigit(raw[i])) return false;
  }
  return true;
}

function isAsciiWordChar(ch: string | undefined): boolean {
  if (!ch) return false;
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');
}

function startsWithVttTimestamp(raw: string): boolean {
  let i = 0;
  let digits = 0;
  while (i < raw.length && isDigit(raw[i]) && digits < 4) {
    i += 1;
    digits += 1;
  }
  if (digits < 2 || raw[i] !== ':') return false;
  i += 1;
  if (!isDigit(raw[i]) || !isDigit(raw[i + 1])) return false;
  i += 2;
  if (raw[i] === ':') {
    i += 1;
    if (!isDigit(raw[i]) || !isDigit(raw[i + 1])) return false;
    i += 2;
  }
  return raw[i] === '.' || raw[i] === ',';
}

function isCueTimingLine(line: string): boolean {
  const arrowIdx = line.indexOf('-->');
  if (arrowIdx < 4) return false;
  const left = line.slice(0, arrowIdx).trim();
  const right = line.slice(arrowIdx + 3).trim();
  return startsWithVttTimestamp(left) && startsWithVttTimestamp(right);
}

interface CueVoiceSegment {
  voiceSpeaker: string | null;
  text: string;
  closedVoice: boolean;
}

function scrubSegmentPlainText(rawFragment: string): string {
  const decoded = stripDangerousTagBlocks(decodeHtmlEntities(rawFragment));
  let plain = '';
  let decodedGt = -2;
  let j = 0;
  while (j < decoded.length) {
    if (decoded[j] === '<') {
      const next = decoded[j + 1];
      if (
        decodedGt !== -1 &&
        (next === '/' || next === '!' || next === '?' || isAsciiWordChar(next) || isDigit(next))
      ) {
        const gt = decoded.indexOf('>', j + 1);
        if (gt < 0) {
          decodedGt = -1;
        } else {
          j = gt + 1;
          plain += ' ';
          continue;
        }
      }
      plain += ' ';
      j += 1;
      continue;
    }
    plain += decoded[j] === '>' ? ' ' : decoded[j]!;
    j += 1;
  }
  return collapseSpaces(plain);
}

function splitCueVoiceSegmentsLinear(rawLine: string): CueVoiceSegment[] {
  const safeInput = stripDangerousTagBlocks(rawLine);
  const segments: CueVoiceSegment[] = [];
  let buf = '';
  let currentVoice: string | null = null;
  let cachedGt = -2;
  let i = 0;

  const flushSeg = (closedVoice: boolean) => {
    const cleanText = scrubSegmentPlainText(buf);
    buf = '';
    if (!cleanText && !closedVoice && currentVoice === null) return;
    segments.push({ voiceSpeaker: currentVoice, text: cleanText, closedVoice });
  };

  while (i < safeInput.length) {
    const ch = safeInput[i]!;
    if (ch === '{' && safeInput[i + 1] === '\\') {
      let closeBrace = -1;
      const scanEnd = Math.min(safeInput.length, i + 65);
      for (let k = i + 2; k < scanEnd; k += 1) {
        if (safeInput[k] === '}') {
          closeBrace = k;
          break;
        }
      }
      if (closeBrace !== -1) {
        i = closeBrace + 1;
        continue;
      }
    }
    if (ch === '<') {
      const next = safeInput[i + 1];
      if (
        cachedGt !== -1 &&
        (next === '/' || next === '!' || next === '?' || isAsciiWordChar(next) || isDigit(next))
      ) {
        const gt = safeInput.indexOf('>', i + 1);
        if (gt < 0) {
          cachedGt = -1;
        } else {
          const inner = safeInput.slice(i + 1, gt).trim();
          const lower = toLowerAscii(inner);
          if (lower === 'v' || lower.startsWith('v ') || lower.startsWith('v\t') || lower.startsWith('v.')) {
            flushSeg(false);
            let sp = inner.slice(1);
            if (sp.startsWith('.')) {
              const firstSpace = sp.search(/[ \t]/);
              sp = firstSpace >= 0 ? sp.slice(firstSpace + 1) : '';
            }
            const candidate = clipText(scrubSegmentPlainText(sp), NOTE_TRANSCRIPT_SPEAKER_CHARS_MAX);
            currentVoice = candidate.length > 0 ? candidate : null;
          } else if (lower === '/v') {
            flushSeg(true);
            currentVoice = null;
          } else {
            buf += ' ';
          }
          i = gt + 1;
          continue;
        }
      }
    }
    buf += ch;
    i += 1;
  }

  flushSeg(false);
  return segments;
}

function rawTimestampPrefixLength(raw: string, requireFullMatch: boolean): number {
  let i = 0;
  let digits = 0;
  while (i < raw.length && isDigit(raw[i]) && digits < 4) {
    i += 1;
    digits += 1;
  }
  if (digits < 1 || raw[i] !== ':') return 0;
  i += 1;
  if (!isDigit(raw[i]) || !isDigit(raw[i + 1])) return 0;
  i += 2;
  if (raw[i] === ':') {
    i += 1;
    if (!isDigit(raw[i]) || !isDigit(raw[i + 1])) return 0;
    i += 2;
  }
  if (raw[i] === '.' || raw[i] === ',') {
    i += 1;
    let frac = 0;
    while (i < raw.length && isDigit(raw[i]) && frac < 4) {
      i += 1;
      frac += 1;
    }
    if (frac === 0) return 0;
  }
  if (requireFullMatch) {
    return i === raw.length ? i : 0;
  }
  return raw[i] === ' ' || raw[i] === '\t' ? i : 0;
}

function stripLeadingTimestampPrefix(line: string): { text: string; strippedTs: boolean } {
  let s = line.trimStart();
  let strippedTs = false;
  if (s.startsWith('[')) {
    const close = s.indexOf(']');
    if (close > 1 && close <= 16 && rawTimestampPrefixLength(s.slice(1, close).trim(), true) > 0) {
      s = s.slice(close + 1).trimStart();
      strippedTs = true;
    }
  } else if (s.startsWith('(')) {
    const close = s.indexOf(')');
    if (close > 1 && close <= 16 && rawTimestampPrefixLength(s.slice(1, close).trim(), true) > 0) {
      s = s.slice(close + 1).trimStart();
      strippedTs = true;
    }
  } else {
    const tsLen = rawTimestampPrefixLength(s, false);
    if (tsLen > 0) {
      s = s.slice(tsLen).trimStart();
      strippedTs = true;
    }
  }
  if (strippedTs && (s.startsWith('- ') || s.startsWith('-\t') || s.startsWith('\u2013 ') || s.startsWith('\u2013\t'))) {
    s = s.slice(2).trimStart();
  }
  return { text: s, strippedTs };
}

function matchHeaderSpeakerTime(trimmedLine: string): string | null {
  if (trimmedLine.length < 6 || trimmedLine.length > 84 || !trimmedLine.includes(':')) return null;
  const trimmed = trimmedLine.trim();
  let tokenStart = -1;
  let tsRaw = '';
  const end = trimmed.length;
  if (trimmed.endsWith(']')) {
    const open = trimmed.lastIndexOf('[', end - 2);
    if (open >= 1 && end - open <= 18) {
      tokenStart = open;
      tsRaw = trimmed.slice(open + 1, end - 1).trim();
    }
  } else if (trimmed.endsWith(')')) {
    const open = trimmed.lastIndexOf('(', end - 2);
    if (open >= 1 && end - open <= 18) {
      tokenStart = open;
      tsRaw = trimmed.slice(open + 1, end - 1).trim();
    }
  } else {
    const sp = Math.max(trimmed.lastIndexOf(' '), trimmed.lastIndexOf('\t'));
    if (sp >= 1 && end - sp <= 18) {
      tokenStart = sp + 1;
      tsRaw = trimmed.slice(tokenStart).trim();
    }
  }
  if (tokenStart <= 0 || rawTimestampPrefixLength(tsRaw, true) === 0) return null;
  let before = trimmed.slice(0, tokenStart).trimEnd();
  if (before.endsWith('-') || before.endsWith('\u2013')) {
    before = before.slice(0, -1).trimEnd();
  }
  if (!before || before.includes(':') || before.includes('/') || before.includes('\\')) return null;
  return cleanSpeakerCandidate(before);
}

function cleanSpeakerCandidate(raw: string): string | null {
  let s = raw.trim();
  if (s.startsWith('- ') || s.startsWith('* ')) s = s.slice(2).trim();
  if (s.startsWith('**') && s.endsWith('**') && s.length > 4) s = s.slice(2, -2).trim();
  if (s.startsWith('[') && s.endsWith(']') && s.length > 2) s = s.slice(1, -1).trim();
  s = collapseSpaces(s);
  if (s.length < 2 || s.length > NOTE_TRANSCRIPT_SPEAKER_CHARS_MAX) return null;
  if (isAsciiDigits(s) || s.includes('-->')) return null;
  if (/\/\/|www\.|@/i.test(s)) return null;
  if (/[.!?;]/.test(s.replace(/(?<![\p{L}\p{N}])\p{Lu}\p{L}{0,3}\./gu, ''))) return null;
  if (s.split(' ').length > 6) return null;
  const lower = foldAscii(s);
  if (
    lower === 'http' ||
    lower === 'https' ||
    lower === 'mailto' ||
    lower === 'note' ||
    lower === 'notes' ||
    lower === 'summary' ||
    lower === 'topic' ||
    lower === 'agenda' ||
    lower === 'deadline' ||
    lower === 'due' ||
    lower === 'due date' ||
    lower === 'meeting' ||
    lower === 'title' ||
    lower === 'date' ||
    lower === 'time' ||
    lower === 'tom tat' ||
    lower === 'quyet dinh' ||
    lower === 'decisions' ||
    lower === 'decision' ||
    lower === 'decided' ||
    lower === 'agreed' ||
    lower === 'conclusion' ||
    lower === 'ket luan' ||
    lower === 'thong nhat' ||
    lower === 'chot' ||
    lower === 'da chot' ||
    lower === 'dong y' ||
    lower === 'action item' ||
    lower === 'action items' ||
    lower === 'action' ||
    lower === 'todo' ||
    lower === 'to-do' ||
    lower === 'to-dos' ||
    lower === 'task' ||
    lower === 'tasks' ||
    lower === 'next step' ||
    lower === 'next steps' ||
    lower === 'viec can lam' ||
    lower === 'hanh dong' ||
    lower === 'dau viec' ||
    lower === 'can lam' ||
    lower === 'giao viec' ||
    lower === 'ghi chu' ||
    lower === 'muc tieu' ||
    lower === 'han' ||
    lower === 'han chot' ||
    lower === 'chu de' ||
    lower === 'cuoc hop' ||
    lower === 'ngay hop' ||
    lower === 'thoi gian'
  ) {
    return null;
  }
  return s;
}

function extractSpeakerPrefixNoTs(textWithoutTs: string): { speaker: string | null; text: string } {
  const colonIdx = textWithoutTs.indexOf(':');
  if (colonIdx >= 2 && colonIdx <= 64) {
    const before = textWithoutTs.slice(0, colonIdx);
    const after = textWithoutTs.slice(colonIdx + 1).trim();
    if (!before.includes('/') && !before.includes('\\') && !before.includes('://')) {
      const candidate = cleanSpeakerCandidate(before);
      if (candidate && after.length > 0) {
        return { speaker: candidate, text: after };
      }
    }
  }
  return { speaker: null, text: textWithoutTs };
}

function extractSpeakerPrefix(line: string): { speaker: string | null; text: string } {
  return extractSpeakerPrefixNoTs(stripLeadingTimestampPrefix(line).text);
}

function isWebVttMagicLine(trimmed: string): boolean {
  const upper = trimmed.toUpperCase();
  return (
    upper === 'WEBVTT' ||
    upper.startsWith('WEBVTT ') ||
    upper.startsWith('WEBVTT\t') ||
    upper.startsWith('WEBVTT-')
  );
}

function detectFormat(lines: readonly string[], requested: NoteTranscriptSourceFormat): NoteTranscriptDetectedFormat {
  if (requested === 'vtt' || requested === 'srt' || requested === 'txt') return requested;
  for (let i = 0; i < Math.min(lines.length, 40); i += 1) {
    const trimmed = lines[i]!.trim();
    if (trimmed === '') continue;
    if (isWebVttMagicLine(trimmed)) {
      return 'vtt';
    }
    break;
  }
  for (let i = 0; i < Math.min(lines.length, 80); i += 1) {
    const trimmed = lines[i]!.trim();
    if (isCueTimingLine(trimmed)) {
      const arrow = trimmed.indexOf('-->');
      const left = trimmed.slice(0, arrow);
      if (left.includes(',') && !left.includes('.')) return 'srt';
      return 'vtt';
    }
  }
  return 'txt';
}

function isVttMetadataBlockHeader(trimmed: string): boolean {
  return (
    trimmed === 'NOTE' ||
    trimmed.startsWith('NOTE ') ||
    trimmed.startsWith('NOTE\t') ||
    trimmed === 'STYLE' ||
    trimmed.startsWith('STYLE ') ||
    trimmed === 'REGION' ||
    trimmed.startsWith('REGION ')
  );
}

/** Measures UTF-8 byte length safely in browser or Node runtimes without Node Buffer. */
export function measureUtf8Bytes(text: string): number {
  if (UTF8_ENCODER) {
    return UTF8_ENCODER.encode(text).length;
  }
  return text.length * 3;
}

/** Returns detected format extension for uploaded transcript filename, or null when unsupported. */
export function transcriptFormatFromFilename(filename: string): NoteTranscriptDetectedFormat | null {
  const dot = filename.lastIndexOf('.');
  if (dot < 0 || dot === filename.length - 1) return null;
  const ext = filename.slice(dot + 1).trim().toLowerCase();
  if (!ALLOWED_TRANSCRIPT_EXTENSIONS.has(ext)) return null;
  if (ext === 'vtt') return 'vtt';
  if (ext === 'srt') return 'srt';
  return 'txt';
}

/** Derives a clean default meeting note title hint from an uploaded file name. */
export function suggestTranscriptTitleFromFilename(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? filename;
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const cleaned = stripControlsAndInvisible(stem).replace(/[_-]+/g, ' ');
  return clipText(collapseSpaces(cleaned), NOTE_TITLE_MAX);
}

/** Validates file extension and byte size BEFORE reading file bytes into memory. */
export function validateTranscriptUploadFile(file: { name: string; size: number }): NoteTranscriptDetectedFormat {
  const format = transcriptFormatFromFilename(file.name);
  if (!format) {
    throw new TranscriptFileValidationError(
      'UNSUPPORTED_TYPE',
      'Only .vtt, .srt, or .txt transcript files are supported',
    );
  }
  if (!Number.isFinite(file.size) || file.size <= 0) {
    throw new TranscriptFileValidationError('EMPTY_FILE', 'Transcript file is empty');
  }
  if (file.size > NOTE_TRANSCRIPT_MAX_BYTES) {
    throw new TranscriptFileValidationError('FILE_TOO_LARGE', 'Transcript file exceeds maximum allowed size');
  }
  return format;
}

/** Decodes uploaded transcript bytes strictly as UTF-8, rejecting UTF-16 BOMs and NUL/malformed bytes. */
export function decodeTranscriptFileBytes(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) {
    throw new TranscriptFileValidationError('EMPTY_FILE', 'Transcript file is empty');
  }
  if (bytes.byteLength > NOTE_TRANSCRIPT_MAX_BYTES) {
    throw new TranscriptFileValidationError('FILE_TOO_LARGE', 'Transcript file exceeds maximum allowed size');
  }
  if (
    (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) ||
    (bytes.byteLength >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff)
  ) {
    throw new TranscriptFileValidationError('INVALID_ENCODING', 'UTF-16 encoded transcript files are not supported');
  }
  const hasUtf8Bom = bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const slice = hasUtf8Bom ? bytes.subarray(3) : bytes;
  for (let i = 0; i < slice.byteLength; i += 1) {
    if (slice[i] === 0) {
      throw new TranscriptFileValidationError('INVALID_ENCODING', 'Transcript contains NUL bytes');
    }
  }
  let decoded: string;
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(slice);
  } catch {
    throw new TranscriptFileValidationError('INVALID_ENCODING', 'Transcript file must be valid UTF-8 text');
  }
  if (decoded.includes('\uFFFD')) {
    throw new TranscriptFileValidationError('INVALID_ENCODING', 'Transcript contains Unicode replacement characters');
  }
  if (stripControlsAndInvisible(decoded).trim().length === 0) {
    throw new TranscriptFileValidationError('EMPTY_FILE', 'Transcript file contains no readable text');
  }
  return decoded;
}

function applyVoiceSegmentsInPlainModeClient(
  initialSpeaker: string | null,
  segs: readonly CueVoiceSegment[],
  pushParsedUtterance: (speaker: string | null, text: string) => void,
): string | null {
  let active: string | null = initialSpeaker;
  for (const seg of segs) {
    if (seg.voiceSpeaker !== null) {
      if (seg.text) {
        pushParsedUtterance(seg.voiceSpeaker, seg.text);
      }
      active = seg.closedVoice ? null : seg.voiceSpeaker;
    } else {
      if (seg.text) {
        if (active) {
          pushParsedUtterance(active, seg.text);
        } else {
          const extracted = extractSpeakerPrefix(seg.text);
          pushParsedUtterance(extracted.speaker, extracted.text);
        }
      }
      if (seg.closedVoice) {
        active = null;
      }
    }
  }
  return active;
}

/** Parses WebVTT (.vtt), SubRip (.srt), and speaker-prefixed transcripts strictly in O(n) time. */
export function parseTranscriptLinearClient(
  rawInput: string,
  requestedFormat: NoteTranscriptSourceFormat = 'auto',
): ParsedTranscriptResult {
  const truncatedByChars = rawInput.length > NOTE_TRANSCRIPT_MAX_CHARS;
  const boundedInput = truncatedByChars ? sliceSurrogateSafe(rawInput, NOTE_TRANSCRIPT_MAX_CHARS) : rawInput;
  const normalized = stripControlsAndInvisible(boundedInput).replace(/\r\n?/g, '\n');
  const rawLines = normalized.split('\n');
  const detectedFormat = detectFormat(rawLines, requestedFormat);

  const speakers: string[] = [];
  const speakerSeen = new Set<string>();
  const recordSpeaker = (speaker: string | null) => {
    if (!speaker) return;
    const key = speaker.toLowerCase();
    if (!speakerSeen.has(key) && speakers.length < NOTE_TRANSCRIPT_SPEAKERS_MAX) {
      speakerSeen.add(key);
      speakers.push(speaker);
    }
  };

  const utterances: ParsedTranscriptUtterance[] = [];
  let truncatedByUtterances = false;
  let inVttHeaderMeta = false;
  let inCue = detectedFormat === 'txt';
  let sawWebVttHeader = false;
  let activeSpeaker: string | null = null;
  let activeSpeakerOpen = false;
  let pendingHeaderSpeaker: string | null = null;
  let currentCueParts: string[] = [];

  const pushParsedUtterance = (speaker: string | null, text: string) => {
    const cleanText = collapseSpaces(text);
    if (!cleanText) return;
    if (utterances.length < MAX_UTTERANCES) {
      recordSpeaker(speaker);
      utterances.push({ speaker, text: cleanText });
    } else {
      truncatedByUtterances = true;
    }
  };

  const flushCueSegment = () => {
    if (currentCueParts.length === 0) {
      return;
    }
    const joined = collapseSpaces(currentCueParts.join(' '));
    currentCueParts = [];
    if (!joined) return;
    if (activeSpeaker !== null) {
      pushParsedUtterance(activeSpeaker, joined);
    } else {
      const extracted = extractSpeakerPrefix(joined);
      pushParsedUtterance(extracted.speaker, extracted.text);
    }
  };

  const flushCue = () => {
    flushCueSegment();
    activeSpeaker = null;
    activeSpeakerOpen = false;
  };

  for (let i = 0; i < rawLines.length; i += 1) {
    const trimmed = rawLines[i]!.trim();

    if (detectedFormat === 'vtt' || detectedFormat === 'srt') {
      if (trimmed === '') {
        inVttHeaderMeta = false;
        flushCue();
        inCue = false;
        continue;
      }

      if (detectedFormat === 'vtt' && !sawWebVttHeader && isWebVttMagicLine(trimmed)) {
        sawWebVttHeader = true;
        inVttHeaderMeta = true;
        continue;
      }

      if (detectedFormat === 'vtt' && isVttMetadataBlockHeader(trimmed) && !inCue) {
        inVttHeaderMeta = true;
        continue;
      }

      if (isCueTimingLine(trimmed)) {
        inVttHeaderMeta = false;
        flushCue();
        inCue = true;
        continue;
      }

      if (inVttHeaderMeta) continue;

      if (!inCue && isAsciiDigits(trimmed)) {
        const nextLine = rawLines[i + 1]?.trim() ?? '';
        if (isCueTimingLine(nextLine)) continue;
      }

      if (!inCue) {
        const nextLine = rawLines[i + 1]?.trim() ?? '';
        if (isCueTimingLine(nextLine)) continue;
      }

      const segs = splitCueVoiceSegmentsLinear(trimmed);
      for (const seg of segs) {
        if (seg.voiceSpeaker !== null) {
          if (currentCueParts.length > 0 && seg.voiceSpeaker !== activeSpeaker) {
            flushCueSegment();
          }
          activeSpeaker = seg.voiceSpeaker;
          activeSpeakerOpen = !seg.closedVoice;
          if (seg.text) currentCueParts.push(seg.text);
          if (seg.closedVoice) {
            if (currentCueParts.length > 0) flushCueSegment();
            activeSpeaker = null;
            activeSpeakerOpen = false;
          }
        } else {
          if (seg.text) {
            if (!activeSpeakerOpen) {
              const textExtracted = extractSpeakerPrefix(seg.text);
              if (textExtracted.speaker !== null) {
                if (currentCueParts.length > 0) {
                  flushCueSegment();
                }
                activeSpeaker = textExtracted.speaker;
                currentCueParts.push(textExtracted.text);
                if (seg.closedVoice) {
                  flushCueSegment();
                  activeSpeaker = null;
                  activeSpeakerOpen = false;
                }
                continue;
              }
            }
            currentCueParts.push(seg.text);
          }
          if (seg.closedVoice) {
            if (currentCueParts.length > 0) flushCueSegment();
            activeSpeaker = null;
            activeSpeakerOpen = false;
          }
        }
      }
    } else {
      if (trimmed === '') {
        pendingHeaderSpeaker = null;
        continue;
      }
      const segs = splitCueVoiceSegmentsLinear(trimmed);
      if (segs.length === 0) continue;
      if (segs.some((s) => s.voiceSpeaker !== null || s.closedVoice)) {
        pendingHeaderSpeaker = applyVoiceSegmentsInPlainModeClient(pendingHeaderSpeaker, segs, pushParsedUtterance);
        continue;
      }
      const lineText = segs.map((s) => s.text).filter(Boolean).join(' ');
      if (!lineText) continue;
      const headerSpeaker = matchHeaderSpeakerTime(lineText);
      if (headerSpeaker) {
        pendingHeaderSpeaker = headerSpeaker;
        continue;
      }
      const tsStripped = stripLeadingTimestampPrefix(lineText);
      const extracted = extractSpeakerPrefixNoTs(tsStripped.text);
      let finalSpeaker: string | null;
      let text: string;
      if (extracted.speaker) {
        pendingHeaderSpeaker = null;
        finalSpeaker = extracted.speaker;
        text = extracted.text;
      } else if (tsStripped.strippedTs) {
        pendingHeaderSpeaker = null;
        finalSpeaker = null;
        text = tsStripped.text;
      } else if (pendingHeaderSpeaker) {
        finalSpeaker = pendingHeaderSpeaker;
        text = extracted.text;
      } else {
        finalSpeaker = null;
        text = extracted.text;
      }
      pushParsedUtterance(finalSpeaker, text);
    }
  }

  flushCue();

  const plainLines = utterances.map((u) => (u.speaker ? `${u.speaker}: ${u.text}` : u.text));
  return {
    detectedFormat,
    speakers,
    utterances,
    plainText: plainLines.join('\n'),
    truncated: truncatedByChars || truncatedByUtterances,
  };
}

function addLocalDays(isoDate: string, deltaDays: number): string | null {
  if (!isRealCalendarDate(isoDate)) return null;
  const [yStr, mStr, dStr] = isoDate.split('-');
  const ms = Date.UTC(Number(yStr), Number(mStr) - 1, Number(dStr) + deltaDays);
  const d = new Date(ms);
  const year = String(d.getUTCFullYear()).padStart(4, '0');
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const out = `${year}-${month}-${day}`;
  return isRealCalendarDate(out) ? out : null;
}

function lastDayOfMonthIso(year: number, month: number): string | null {
  if (month < 1 || month > 12) return null;
  const d = new Date(Date.UTC(year, month, 0));
  const iso = `${String(d.getUTCFullYear()).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
  return isRealCalendarDate(iso) ? iso : null;
}

/** Extracts an explicit YYYY-MM-DD / DD-MM(-YYYY) or relative weekday date grounded in `text`. */
export function extractGroundedDueDate(text: string, today: string): string | null {
  const hasValidToday = isRealCalendarDate(today);
  const todayYear = hasValidToday ? Number(today.slice(0, 4)) : 0;
  const todayMonth = hasValidToday ? Number(today.slice(5, 7)) : 0;

  for (const isoMatch of text.matchAll(ISO_DATE_RE)) {
    const candidate = `${isoMatch[1]}-${isoMatch[3]!.padStart(2, '0')}-${isoMatch[4]!.padStart(2, '0')}`;
    if (isRealCalendarDate(candidate)) return candidate;
  }

  for (const dmyMatch of text.matchAll(DMY_DATE_RE)) {
    const dayNum = Number(dmyMatch[1]);
    const monthNum = Number(dmyMatch[3]);
    const yearRaw = dmyMatch[4];
    let yearNum: number;
    if (yearRaw && yearRaw.length === 4) {
      yearNum = Number(yearRaw);
    } else if (yearRaw && yearRaw.length === 2) {
      if (!hasValidToday) continue;
      yearNum = Math.floor(todayYear / 100) * 100 + Number(yearRaw);
    } else {
      if (!hasValidToday) continue;
      yearNum = monthNum < todayMonth && todayMonth === 12 ? todayYear + 1 : todayYear;
    }
    if (dayNum >= 1 && dayNum <= 31 && monthNum >= 1 && monthNum <= 12) {
      const candidate = `${String(yearNum).padStart(4, '0')}-${String(monthNum).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;
      if (isRealCalendarDate(candidate)) return candidate;
    }
  }

  const folded = foldAscii(text);
  for (const viDateMatch of folded.matchAll(VI_DATE_RE)) {
    const dayNum = Number(viDateMatch[1]);
    const monthNum = Number(viDateMatch[2]);
    const yearRaw = viDateMatch[3];
    let yearNum: number;
    if (yearRaw) {
      yearNum = Number(yearRaw);
    } else {
      if (!hasValidToday) continue;
      yearNum = monthNum < todayMonth && todayMonth === 12 ? todayYear + 1 : todayYear;
    }
    if (dayNum >= 1 && dayNum <= 31 && monthNum >= 1 && monthNum <= 12) {
      const candidate = `${String(yearNum).padStart(4, '0')}-${String(monthNum).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;
      if (isRealCalendarDate(candidate)) return candidate;
    }
  }

  if (hasValidToday) {
    if (/(?:^|[^a-z0-9])(?:hom nay|today)(?=[^a-z0-9]|$)/.test(folded)) {
      return today;
    }
    if (/(?:^|[^a-z0-9])(?:ngay kia|ngay mot|day after tomorrow)(?=[^a-z0-9]|$)/.test(folded)) {
      return addLocalDays(today, 2);
    }
    const withoutDayAfter = folded.replace(/(?:^|[^a-z0-9])day after tomorrow(?=[^a-z0-9]|$)/g, ' ');
    if (/(?:^|[^a-z0-9])(?:ngay mai|sang mai|chieu mai|toi mai|tomorrow)(?=[^a-z0-9]|$)/.test(withoutDayAfter)) {
      return addLocalDays(today, 1);
    }

    for (const entry of WEEKDAY_DETECTOR) {
      for (const wdMatch of folded.matchAll(entry.re)) {
        const matchIndex = wdMatch.index ?? 0;
        const tokenStart = matchIndex + (wdMatch[0].length - wdMatch[1]!.length);
        const prefix = folded.slice(Math.max(0, tokenStart - 16), tokenStart);
        const suffix = folded.slice(tokenStart + wdMatch[1]!.length, tokenStart + wdMatch[1]!.length + 24);
        const isNextWeek =
          /^\s+(tuan sau|tuan toi|next week)(?=[^a-z0-9]|$)/.test(suffix) ||
          /(?:^|[^a-z0-9])next\s+$/.test(prefix) ||
          /(?:^|[^a-z0-9])(?:tuan sau|tuan toi|next week)\s*$/.test(prefix);
        const [yStr, mStr, dStr] = today.split('-');
        const currentDow = new Date(Date.UTC(Number(yStr), Number(mStr) - 1, Number(dStr))).getUTCDay();
        const isoCurrent = currentDow === 0 ? 7 : currentDow;
        const isoTarget = entry.weekday === 0 ? 7 : entry.weekday;
        let delta = isoTarget - isoCurrent;
        if (isNextWeek) {
          delta += 7;
        } else if (delta < 0) {
          delta += 7;
        }
        return addLocalDays(today, delta);
      }
    }
  }

  for (const eomMatch of folded.matchAll(END_OF_MONTH_RE)) {
    const phrase = eomMatch[1]!;
    const matchIndex = eomMatch.index ?? 0;
    const phraseEnd = matchIndex + eomMatch[0].length;
    const suffix = folded.slice(phraseEnd, phraseEnd + 32);

    if (phrase === 'end of next month') {
      if (!hasValidToday) continue;
      const targetYear = todayMonth === 12 ? todayYear + 1 : todayYear;
      const targetMonth = todayMonth === 12 ? 1 : todayMonth + 1;
      return lastDayOfMonthIso(targetYear, targetMonth);
    }
    if (phrase !== 'cuoi thang') {
      if (!hasValidToday) continue;
      return lastDayOfMonthIso(todayYear, todayMonth);
    }

    const numMonthMatch = CUOI_THANG_NUM_MONTH_RE.exec(suffix);
    if (numMonthMatch) {
      const monthNum = Number(numMonthMatch[1]);
      if (monthNum >= 1 && monthNum <= 12) {
        let targetYear: number;
        if (numMonthMatch[2]) {
          targetYear = Number(numMonthMatch[2]);
        } else {
          if (!hasValidToday) continue;
          targetYear = monthNum < todayMonth && todayMonth === 12 ? todayYear + 1 : todayYear;
        }
        const iso = lastDayOfMonthIso(targetYear, monthNum);
        if (iso) return iso;
      }
      continue;
    }
    if (CUOI_THANG_BAD_NUM_RE.test(suffix)) {
      continue;
    }
    if (CUOI_THANG_THIS_RE.test(suffix)) {
      if (!hasValidToday) continue;
      return lastDayOfMonthIso(todayYear, todayMonth);
    }
    if (CUOI_THANG_NEXT_RE.test(suffix)) {
      if (!hasValidToday) continue;
      const targetYear = todayMonth === 12 ? todayYear + 1 : todayYear;
      const targetMonth = todayMonth === 12 ? 1 : todayMonth + 1;
      return lastDayOfMonthIso(targetYear, targetMonth);
    }
    if (CUOI_THANG_OTHER_QUAL_RE.test(suffix)) {
      continue;
    }
    if (!hasValidToday) continue;
    return lastDayOfMonthIso(todayYear, todayMonth);
  }

  return null;
}

function isActionableUtterance(text: string): { matched: boolean; strippedTitle: string } {
  const trimmed = text.trim();
  if (!trimmed) return { matched: false, strippedTitle: '' };

  const prefixMatch = ACTION_PREFIX_RE.exec(trimmed);
  if (prefixMatch) {
    return { matched: true, strippedTitle: collapseSpaces(prefixMatch[1]!) };
  }
  if (/^[-*+]\s*\[\s\]\s+/.test(trimmed)) {
    return { matched: true, strippedTitle: collapseSpaces(trimmed.replace(/^[-*+]\s*\[\s\]\s+/, '')) };
  }

  const folded = foldAscii(trimmed);
  if (ACTION_SIGNALS_VI_RE.test(folded) || ACTION_SIGNALS_EN_RE.test(folded)) {
    const clean = collapseSpaces(
      trimmed
        .replace(/^(?:tôi|mình|em|anh|chị)\s+sẽ\s+/iu, '')
        .replace(/^(?:i|we)\s+(?:will|'ll)\s+/iu, '')
        .replace(/^let's\s+/iu, ''),
    );
    if (clean.length >= 4) {
      const firstCp = clean.codePointAt(0);
      const firstLen = firstCp !== undefined && firstCp > 0xffff ? 2 : 1;
      return { matched: true, strippedTitle: clean.slice(0, firstLen).toUpperCase() + clean.slice(firstLen) };
    }
  }
  return { matched: false, strippedTitle: trimmed };
}

function isDecisionUtterance(text: string): boolean {
  const folded = foldAscii(text).trim();
  return folded.startsWith('chot ') || DECISION_COLON_RE.test(folded) || DECISION_PHRASE_RE.test(folded);
}

function defaultMeetingTitle(language: TranscriptLanguage): string {
  return language === 'en' ? 'Meeting notes from transcript' : 'Biên bản từ bản ghi cuộc họp';
}

/** 0ms deterministic client preview matching the server deterministic extractor. */
export function buildClientTranscriptProposalPreview(input: {
  transcript: string;
  titleHint?: string | undefined;
  format?: NoteTranscriptSourceFormat | undefined;
  today: string;
  language?: TranscriptLanguage | undefined;
}): NoteTranscriptProposal {
  const language: TranscriptLanguage = input.language ?? 'vi';
  const parsed = parseTranscriptLinearClient(input.transcript, input.format ?? 'auto');
  const titleHint = input.titleHint ? clipText(collapseSpaces(stripControlsAndInvisible(input.titleHint)), NOTE_TITLE_MAX) : '';
  const title = titleHint || defaultMeetingTitle(language);

  const decisions: string[] = [];
  const bullets: string[] = [];
  const actionItems: NoteTranscriptActionItemProposal[] = [];
  const seenBullets = new Set<string>();
  const seenDecisions = new Set<string>();
  const seenActions = new Set<string>();

  for (const u of parsed.utterances) {
    if (isDecisionUtterance(u.text) && decisions.length < NOTE_TRANSCRIPT_DECISIONS_MAX) {
      const decText = clipText(u.speaker ? `${u.speaker}: ${u.text}` : u.text, NOTE_TRANSCRIPT_BULLET_CHARS_MAX);
      const dKey = decText.toLowerCase();
      if (decText && !seenDecisions.has(dKey)) {
        seenDecisions.add(dKey);
        decisions.push(decText);
      }
    }

    const action = isActionableUtterance(u.text);
    if (action.matched && actionItems.length < NOTE_TRANSCRIPT_ACTION_ITEMS_MAX) {
      const actionTitle = clipText(action.strippedTitle, NOTE_TRANSCRIPT_ACTION_TITLE_MAX);
      const actKey = `${u.speaker?.toLowerCase() ?? ''}:${actionTitle.toLowerCase()}`;
      if (actionTitle && !seenActions.has(actKey)) {
        seenActions.add(actKey);
        actionItems.push({
          title: actionTitle,
          speaker: u.speaker ? clipText(u.speaker, NOTE_TRANSCRIPT_SPEAKER_CHARS_MAX) : null,
          dueOn: extractGroundedDueDate(u.text, input.today),
        });
      }
    }

    if (bullets.length < NOTE_TRANSCRIPT_BULLETS_MAX) {
      const bulletText = clipText(
        u.speaker ? `${u.speaker}: ${u.text}` : u.text,
        NOTE_TRANSCRIPT_BULLET_CHARS_MAX,
      );
      const bKey = bulletText.toLowerCase();
      if (bulletText.length >= 4 && !seenBullets.has(bKey)) {
        seenBullets.add(bKey);
        bullets.push(bulletText);
      }
    }
  }

  let summary = '';
  if (parsed.utterances.length > 0) {
    const lead = bullets.slice(0, 3);
    const speakerPart =
      parsed.speakers.length > 0
        ? language === 'en'
          ? `Participants: ${parsed.speakers.slice(0, 6).join(', ')}. `
          : `Thành phần trao đổi: ${parsed.speakers.slice(0, 6).join(', ')}. `
        : '';
    summary = clipText(`${speakerPart}${lead.join(' ')}`, NOTE_TRANSCRIPT_SUMMARY_CHARS_MAX);
  }

  return {
    detectedFormat: parsed.detectedFormat,
    title,
    summary,
    bullets,
    decisions,
    speakers: parsed.speakers,
    actionItems,
  };
}

function sanitizeMarkdownInline(raw: string): string {
  return collapseSpaces(stripControlsAndInvisible(raw));
}

function sanitizeMarkdownSpeakerTag(raw: string): string {
  return collapseSpaces(sanitizeMarkdownInline(raw).replace(/[[\]]/g, ''));
}

/** Builds clean Markdown note body bounded within NOTE_BODY_MAX (zero HTML, zero em dashes). */
export function formatTranscriptNoteMarkdown(params: {
  summary: string;
  bullets: readonly string[];
  decisions: readonly string[];
  actionItems: readonly NoteTranscriptActionItemProposal[];
  speakers: readonly string[];
  detectedFormat: NoteTranscriptDetectedFormat;
  language: TranscriptLanguage;
}): string {
  const isEn = params.language === 'en';
  const sections: string[] = [];

  const metaParts: string[] = [
    isEn ? `Format: ${params.detectedFormat.toUpperCase()}` : `Định dạng: ${params.detectedFormat.toUpperCase()}`,
  ];
  const cleanSpeakers = params.speakers.map((s) => sanitizeMarkdownInline(s)).filter(Boolean);
  if (cleanSpeakers.length > 0) {
    metaParts.push(
      isEn ? `Speakers: ${cleanSpeakers.join(', ')}` : `Người tham gia: ${cleanSpeakers.join(', ')}`,
    );
  }
  sections.push(`_${metaParts.join(' · ')}_`);

  const summaryTrim = sanitizeMarkdownInline(params.summary);
  if (summaryTrim) {
    sections.push(`${isEn ? '## Summary' : '## Tóm tắt'}\n${summaryTrim}`);
  }

  const cleanBullets = params.bullets.map((b) => sanitizeMarkdownInline(b)).filter(Boolean);
  if (cleanBullets.length > 0) {
    sections.push(`${isEn ? '## Key points' : '## Nội dung chính'}\n${cleanBullets.map((b) => `- ${b}`).join('\n')}`);
  }

  const cleanDecisions = params.decisions.map((d) => sanitizeMarkdownInline(d)).filter(Boolean);
  if (cleanDecisions.length > 0) {
    sections.push(
      `${isEn ? '## Decisions' : '## Quyết định'}\n${cleanDecisions.map((d) => `- ${d}`).join('\n')}`,
    );
  }

  const cleanActionLines: string[] = [];
  for (const item of params.actionItems) {
    const title = sanitizeMarkdownInline(item.title);
    if (!title) continue;
    const sp = item.speaker ? sanitizeMarkdownSpeakerTag(item.speaker) : '';
    const rawDue = item.dueOn ? sanitizeMarkdownInline(item.dueOn) : '';
    const due = isRealCalendarDate(rawDue) ? rawDue : '';
    const spPrefix = sp ? `[${sp}] ` : '';
    const dueSuffix = due ? ` (${due})` : '';
    cleanActionLines.push(`- [ ] ${spPrefix}${title}${dueSuffix}`);
  }
  if (cleanActionLines.length > 0) {
    sections.push(`${isEn ? '## Action items' : '## Công việc cần làm'}\n${cleanActionLines.join('\n')}`);
  }

  const full = sections.join('\n\n');
  if (full.length <= NOTE_BODY_MAX) return full;
  return `${sliceSurrogateSafe(full, NOTE_BODY_MAX - 3).trimEnd()}...`;
}

export interface TranscriptIdempotencyEntry {
  signature: string;
  key: string;
}

export function resolveTranscriptIdempotencyKey(
  current: TranscriptIdempotencyEntry | null,
  signature: string,
  createKey: () => string = () => crypto.randomUUID(),
): TranscriptIdempotencyEntry {
  if (current && current.signature === signature) return current;
  return { signature, key: createKey() };
}
