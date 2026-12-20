// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic helpers for the Live Recording Studio & Scratchpad Workbench (#9719):
// quick-tag timestamp insertion with NOTES_BODY_MAX code-point guard, pre-recording countdown pills,
// start-readiness blocker detection, Vietnamese diacritic-insensitive live transcript filtering,
// and sanitized plain-text copy formatters. Zero RPCs; works 100% with AI off.
import { NOTES_BODY_MAX, WRITTEN_CONSENT_METHODS, type ActionItemView, type LiveLine, type MeetingConsentPolicy, type MeetingResults } from '@ludy/kernel-contract';
import { formatClock, startBlocker } from '@ludy/meeting-recorder';
import { foldWord } from './search-fold.ts';
import { foldSegmentWords, parseSearchTerms } from './transcript-search.ts';

export const SCRATCHPAD_QUICK_TAGS = ['decision', 'action', 'question'] as const;
export type ScratchpadQuickTag = (typeof SCRATCHPAD_QUICK_TAGS)[number];

export const RECORD_STARTING_SOON_WINDOW_MS = 5 * 60_000;
export const RECORD_COUNTDOWN_MAX_WINDOW_MS = 60 * 60_000;

export type RecordUpcomingCountdown =
  | 'in_progress'
  | 'starting_soon'
  | { readonly kind: 'in_minutes'; readonly minutes: number }
  | null;

export type RecordingStartBlocker =
  | 'busy'
  | 'unsupported'
  | 'title'
  | 'uploadFile'
  | 'consentMethod'
  | 'consentAgreed'
  | null;

export interface RecordingStartReadinessInput {
  mode: 'live' | 'upload';
  title: string;
  consentPolicy?: MeetingConsentPolicy | undefined;
  consentMethod: string;
  consentAgreed: boolean;
  unsupported: boolean;
  hasUploadAudioFile: boolean;
  uploadingFile: boolean;
  phase: string;
}

/** True when a server mutation rejected the consent method under an org's strict consent policy (422). */
export function isConsentMethodNotAllowed(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'CONSENT_METHOD_NOT_ALLOWED';
}

export type QuickTagInsertResult =
  | { readonly ok: true; readonly value: string; readonly cursor: number }
  | { readonly ok: false; readonly reason: 'too_long' };

export interface RunningVyNotesSnapshot {
  readonly summary: string;
  readonly decisions: readonly string[];
  readonly items?: readonly Pick<ActionItemView, 'title' | 'who' | 'when' | 'whenDate' | 'stage' | 'status'>[] | undefined;
}

const QUICK_TAG_LABELS: Record<'vi' | 'en', Record<ScratchpadQuickTag, string>> = {
  vi: {
    decision: 'Quyết định',
    action: 'Việc cần làm',
    question: 'Câu hỏi',
  },
  en: {
    decision: 'Decision',
    action: 'Action',
    question: 'Question',
  },
};

const MAX_CLOCK_SECONDS = 99 * 3600 + 59 * 60 + 59;
const MAX_CLOCK_ELAPSED_MS = MAX_CLOCK_SECONDS * 1000;
const MAX_ISO_TIMESTAMP_CHARS = 64;
const MINUTE_MS = 60_000;

const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/;
const ENGLISH_BCP47_RE = /^en(?:[-_][a-z0-9]{1,8})*$/i;
const INLINE_BREAK_RE = /[\r\n\t\v\f\u0085\p{Zl}\p{Zp}]+/gu;
const STRIPPED_INLINE_RE = /[\p{Cc}\p{Cf}\u034F\u115F\u1160\u180E\u2800\u3164\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}]+/gu;
const STRIPPED_MULTILINE_RE =
  /(?:(?!\n)[\p{Cc}\p{Cf}\u034F\u115F\u1160\u180E\u2800\u3164\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}])+/gu;
const WRITTEN_CONSENT_METHOD_SET = new Set<string>(WRITTEN_CONSENT_METHODS);

function stripLoneSurrogates(value: string): string {
  let out = '';
  let sliceStart = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      out += value.slice(sliceStart, i);
      sliceStart = i + 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      out += value.slice(sliceStart, i);
      sliceStart = i + 1;
    }
  }
  if (sliceStart === 0) return value;
  return out + value.slice(sliceStart);
}

function cleanInlineText(value: string): string {
  if (typeof value !== 'string' || value === '') return '';
  return stripLoneSurrogates(value)
    .replace(INLINE_BREAK_RE, ' ')
    .replace(STRIPPED_INLINE_RE, '')
    .replace(/\s+/g, ' ')
    .trim()
    .normalize('NFC');
}

function cleanMultilineText(value: string): string {
  if (typeof value !== 'string' || value === '') return '';
  return stripLoneSurrogates(value)
    .replace(/\r\n?|\u0085/g, '\n')
    .replace(/[\p{Zl}\p{Zp}]/gu, '\n')
    .replace(/\t+/g, ' ')
    .replace(STRIPPED_MULTILINE_RE, '')
    .trim()
    .normalize('NFC');
}

function normalizeLocale(locale: unknown): 'vi' | 'en' {
  if (typeof locale !== 'string') return 'vi';
  const cleaned = cleanInlineText(locale);
  return ENGLISH_BCP47_RE.test(cleaned) ? 'en' : 'vi';
}

function isValidGregorianDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 100 || month < 1 || month > 12 || day < 1) return false;
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay =
    month === 2 ? (isLeap ? 29 : 28) : month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
  return day <= maxDay;
}

function parseStrictIsoTimestamp(raw: string): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_ISO_TIMESTAMP_CHARS) return null;
  const match = ISO_TIMESTAMP_RE.exec(trimmed);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!isValidGregorianDate(year, month, day)) return null;

  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  if (hour > 23 || minute > 59 || second > 59) return null;

  let offsetMs = 0;
  if (match[8] !== undefined && match[9] !== undefined && match[10] !== undefined) {
    const tzHour = Number(match[9]);
    const tzMinute = Number(match[10]);
    if (tzHour > 23 || tzMinute > 59) return null;
    const sign = match[8] === '+' ? 1 : -1;
    offsetMs = sign * (tzHour * 60 + tzMinute) * MINUTE_MS;
  }

  const ms = match[7] === undefined ? 0 : Number(match[7].slice(0, 3).padEnd(3, '0'));
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second, ms) - offsetMs;
  return Number.isFinite(utcMs) ? utcMs : null;
}

function isInsideSurrogatePair(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return false;
  const prev = text.charCodeAt(index - 1);
  const curr = text.charCodeAt(index);
  return prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff;
}

function normalizeSelectionIndex(text: string, raw: number | null | undefined, fallback: number): number {
  const value = typeof raw === 'number' && Number.isFinite(raw) ? Math.floor(raw) : fallback;
  const clamped = Math.max(0, Math.min(value, text.length));
  return isInsideSurrogatePair(text, clamped) ? clamped - 1 : clamped;
}

function formatLiveClock(seconds: number): string {
  const whole =
    typeof seconds === 'number' && Number.isFinite(seconds)
      ? Math.min(MAX_CLOCK_SECONDS, Math.max(0, Math.floor(seconds)))
      : 0;
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}

function formatDueDay(day: string, locale: 'vi' | 'en'): string {
  const clean = cleanInlineText(day);
  if (clean === '') return '';
  const match = ISO_DAY_RE.exec(clean);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const dayOfMonth = Number(match[3]);
    if (!isValidGregorianDate(year, month, dayOfMonth)) return '';
    return locale === 'vi' ? `${match[3]}/${match[2]}/${match[1]}` : clean;
  }
  return clean;
}

/** Counts Unicode code points (surrogate-pair safe), matching server `NOTES_BODY_MAX` validation. */
export function countCodePoints(text: string): number {
  if (typeof text !== 'string' || text === '') return 0;
  let count = 0;
  for (const _ch of text) count += 1;
  return count;
}

/** Builds a `[mm:ss]` or `[mm:ss] [Tag]` token for the given elapsed milliseconds and locale. */
export function formatQuickTagToken(
  elapsedMs: number,
  tag: ScratchpadQuickTag | null,
  locale: 'vi' | 'en',
): string {
  const safeMs =
    typeof elapsedMs === 'number' && Number.isFinite(elapsedMs)
      ? Math.min(MAX_CLOCK_ELAPSED_MS, Math.max(0, elapsedMs))
      : 0;
  const stamp = `[${formatClock(safeMs)}]`;
  if (typeof tag !== 'string') return stamp;
  const safeLocale = normalizeLocale(locale);
  const labels = Object.hasOwn(QUICK_TAG_LABELS, safeLocale) ? QUICK_TAG_LABELS[safeLocale] : QUICK_TAG_LABELS.vi;
  if (!Object.hasOwn(labels, tag)) return stamp;
  return `${stamp} [${labels[tag]}]`;
}

/**
 * Inserts a timestamp (with optional quick tag) cleanly at the cursor/selection while strictly
 * enforcing `maxCodePoints` (`NOTES_BODY_MAX`). Tagged entries start on a fresh line when inserted
 * after non-empty line text. Never silently truncates.
 */
export function insertScratchpadQuickTag(
  text: string,
  options: {
    elapsedMs: number;
    tag?: ScratchpadQuickTag | null | undefined;
    locale: 'vi' | 'en';
    selectionStart?: number | null | undefined;
    selectionEnd?: number | null | undefined;
    maxCodePoints?: number | undefined;
  },
): QuickTagInsertResult {
  const safeText = typeof text === 'string' ? text : '';
  const rawMax = options.maxCodePoints;
  const maxCodePoints =
    typeof rawMax === 'number' && Number.isFinite(rawMax)
      ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(rawMax)))
      : NOTES_BODY_MAX;
  const hasFiniteStart = typeof options.selectionStart === 'number' && Number.isFinite(options.selectionStart);
  const hasFiniteEnd = typeof options.selectionEnd === 'number' && Number.isFinite(options.selectionEnd);
  const start = hasFiniteStart
    ? normalizeSelectionIndex(safeText, options.selectionStart, safeText.length)
    : hasFiniteEnd
      ? normalizeSelectionIndex(safeText, options.selectionEnd, safeText.length)
      : safeText.length;
  const end = hasFiniteEnd ? normalizeSelectionIndex(safeText, options.selectionEnd, start) : start;
  const from = Math.min(start, end);
  const to = Math.max(start, end);
  const before = safeText.slice(0, from);
  const after = safeText.slice(to);
  const rawTag = options.tag ?? null;
  const tag: ScratchpadQuickTag | null =
    typeof rawTag === 'string' && Object.hasOwn(QUICK_TAG_LABELS.vi, rawTag)
      ? (rawTag as ScratchpadQuickTag)
      : null;
  const token = formatQuickTagToken(options.elapsedMs, tag, options.locale);
  const prefix =
    tag !== null
      ? before.length > 0 && !before.endsWith('\n')
        ? '\n'
        : ''
      : before.length > 0 && !/\s$/.test(before)
        ? ' '
        : '';
  const insertion = `${prefix}${token} `;
  const next = `${before}${insertion}${after}`;
  if (countCodePoints(next) > maxCodePoints) {
    return { ok: false, reason: 'too_long' };
  }
  return { ok: true, value: next, cursor: before.length + insertion.length };
}

/** Sanitizes a recording title for readiness checks and submission (strips lone surrogates, bidi/control/fillers, NFC). */
export function sanitizeRecordingTitle(title: string): string {
  return cleanInlineText(title);
}

/** Sanitizes scratchpad notes for plain-text clipboard copy, stripping bidi and control chars. */
export function sanitizeScratchpadForCopy(text: string): string {
  return cleanMultilineText(text);
}

/**
 * Computes a deterministic pre-recording countdown badge for an upcoming calendar event:
 * - `'in_progress'` when `startsAt <= nowMs < endsAt`
 * - `'starting_soon'` when `0 < startsAt - nowMs <= 5m`
 * - `{ kind: 'in_minutes', minutes }` when `5m < startsAt - nowMs <= 60m`
 * - `null` otherwise (already ended, more than 60m away, or invalid/reversed timestamps)
 */
export function formatRecordUpcomingCountdown(
  startsAt: string,
  endsAt: string,
  nowMs: number = Date.now(),
): RecordUpcomingCountdown {
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) return null;
  const startMs = parseStrictIsoTimestamp(startsAt);
  const endMs = parseStrictIsoTimestamp(endsAt);
  if (startMs === null || endMs === null || endMs <= startMs) return null;
  if (nowMs >= endMs) return null;
  if (nowMs >= startMs) return 'in_progress';
  const diffMs = startMs - nowMs;
  if (diffMs <= RECORD_STARTING_SOON_WINDOW_MS) return 'starting_soon';
  if (diffMs <= RECORD_COUNTDOWN_MAX_WINDOW_MS) {
    return { kind: 'in_minutes', minutes: Math.ceil(diffMs / MINUTE_MS) };
  }
  return null;
}

/**
 * Mirrors the exact disabled conditions of Start Recording / Upload buttons on `/meetings/record`
 * so the polite readiness hint never disagrees with button disabled state.
 */
export function getRecordingStartBlocker(input: RecordingStartReadinessInput): RecordingStartBlocker {
  if (typeof input !== 'object' || input === null) return 'title';
  if (input.phase !== 'idle' || (input.mode === 'upload' && input.uploadingFile)) return 'busy';
  if (input.mode === 'live' && input.unsupported) return 'unsupported';
  const cleanedTitle = cleanInlineText(input.title);
  const strict = input.consentPolicy !== undefined && input.consentPolicy !== 'standard';
  const rawMethod = typeof input.consentMethod === 'string' ? input.consentMethod : '';
  const strictMethod = WRITTEN_CONSENT_METHOD_SET.has(rawMethod) ? rawMethod : '';
  const base = startBlocker({
    title: cleanedTitle,
    consentMethod: strict ? strictMethod : 'told_at_start',
    consentAgreed: strict ? input.consentAgreed === true : true,
  });
  if (base === 'title') return 'title';
  if (input.mode === 'upload' && !input.hasUploadAudioFile) return 'uploadFile';
  if (base === 'consentMethod') return 'consentMethod';
  if (base === 'consentAgreed') return 'consentAgreed';
  return null;
}

function lineMatchesTerms(text: string, cleanedQuery: string, terms: readonly string[]): boolean {
  const cleanText = cleanInlineText(text);
  if (terms.length === 0) {
    return foldWord(cleanText).includes(foldWord(cleanedQuery));
  }
  const words = foldSegmentWords(cleanText);
  if (words.length === 0) return false;
  for (const term of terms) {
    if (!words.some((word) => word.startsWith(term))) return false;
  }
  return true;
}

/** True when a live transcript line matches a Vietnamese diacritic-insensitive keyword query. */
export function matchesLiveLineQuery(line: Pick<LiveLine, 'text'>, query: string): boolean {
  const cleaned = cleanInlineText(query);
  if (cleaned === '') return true;
  return lineMatchesTerms(line?.text ?? '', cleaned, parseSearchTerms(cleaned));
}

/** Client-side diacritic-insensitive filter over polled live transcript lines (always returns a fresh array). */
export function filterLiveTranscriptLines<T extends Pick<LiveLine, 'text'>>(
  lines: readonly T[],
  query: string,
): T[] {
  if (!Array.isArray(lines)) return [];
  const cleaned = cleanInlineText(query);
  if (cleaned === '') return [...lines];
  const terms = parseSearchTerms(cleaned);
  return lines.filter((line) => lineMatchesTerms(line?.text ?? '', cleaned, terms));
}

/** Formats live transcript preview lines as sanitized plain text `[mm:ss] text` for 1-click copy. */
export function formatLiveTranscriptPlainText(
  lines: readonly Pick<LiveLine, 'startSeconds' | 'text'>[],
): string {
  if (!Array.isArray(lines)) return '';
  const out: string[] = [];
  for (const line of lines) {
    if (!line) continue;
    const clean = cleanInlineText(line.text);
    if (clean === '') continue;
    out.push(`[${formatLiveClock(line.startSeconds)}] ${clean}`);
  }
  return out.join('\n');
}

/** Extracts running Vy draft notes from cached `meetings.results.get` data without extra RPCs. */
export function extractRunningVyNotes(
  results: Pick<MeetingResults, 'draft' | 'items'> | null | undefined,
): RunningVyNotesSnapshot | null {
  if (!results) return null;
  const summary = results.draft?.summary ?? '';
  const decisions = Array.isArray(results.draft?.decisions) ? results.draft.decisions : [];
  const items = Array.isArray(results.items) ? results.items : [];
  const draftItems = items.filter((item) => item.stage === 'draft' && item.status !== 'dismissed');
  const hasSummary = cleanMultilineText(summary) !== '';
  const hasDecisions = decisions.some((d) => cleanInlineText(d) !== '');
  const hasItems = draftItems.some((item) => cleanInlineText(item.title) !== '');
  if (!hasSummary && !hasDecisions && !hasItems) return null;
  return { summary, decisions, items: draftItems };
}

/** Formats running Vy draft notes (summary, decisions, draft action items) as sanitized plain text. */
export function formatRunningVyNotesPlainText(
  notes: RunningVyNotesSnapshot | null | undefined,
  locale: 'vi' | 'en' = 'vi',
): string {
  if (!notes) return '';
  const safeLocale = normalizeLocale(locale);
  const summary = cleanMultilineText(notes.summary);
  const decisions = (Array.isArray(notes.decisions) ? notes.decisions : [])
    .map(cleanInlineText)
    .filter((d) => d !== '');
  const duePrefix = safeLocale === 'en' ? 'Due' : 'Hạn';
  const actionLines = (Array.isArray(notes.items) ? notes.items : [])
    .filter((item) => item.stage === 'draft' && item.status !== 'dismissed')
    .flatMap((item) => {
      const title = cleanInlineText(item.title);
      if (title === '') return [];
      const meta: string[] = [];
      const who = cleanInlineText(item.who);
      if (who !== '') meta.push(who);
      const dueFromDate = typeof item.whenDate === 'string' ? formatDueDay(item.whenDate, safeLocale) : '';
      const dueRaw = dueFromDate !== '' ? dueFromDate : cleanInlineText(item.when);
      if (dueRaw !== '') meta.push(`${duePrefix}: ${dueRaw}`);
      return [meta.length > 0 ? `- [ ] ${title} (${meta.join(' | ')})` : `- [ ] ${title}`];
    });

  if (summary === '' && decisions.length === 0 && actionLines.length === 0) return '';

  const header = safeLocale === 'en' ? 'Vy live notes (draft)' : 'Ghi chú trực tiếp của Vy (bản nháp)';
  const sections: string[] = [header];
  if (summary !== '') sections.push(summary);
  if (decisions.length > 0) {
    const heading = safeLocale === 'en' ? 'Decisions:' : 'Quyết định:';
    sections.push([heading, ...decisions.map((d) => `- ${d}`)].join('\n'));
  }
  if (actionLines.length > 0) {
    const heading = safeLocale === 'en' ? 'Action items:' : 'Việc cần làm:';
    sections.push([heading, ...actionLines].join('\n'));
  }
  return sections.join('\n\n');
}
