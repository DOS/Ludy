// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic helpers for Meeting Detail Chapters, Speaker Analytics & Reader Catch-Up Workbench (#9766):
// chapter span calculation, diacritic-insensitive chapter filtering, timestamped TOC plain-text formatting,
// factual Talk-Time and Speaking-Style sorting and plain-text summaries (zero scoring/judgment),
// Vietnam UTC+7 catch-up urgency classification, and catch-up checklist plain-text formatting
// (sanitizing bidi/control characters and stripping raw UUIDs). Zero AI and zero extra RPCs.
import {
  vietnamToday,
  type CatchUpAnswer,
  type CatchUpYourItem,
  type Chapter,
  type SpeakerFigure,
  type SpeakerStyle,
  type TranscriptSegment,
} from '@ludy/kernel-contract';
import { foldSearchText } from './meeting-series-workbench.ts';
import { copyPlainText } from './open-actions-filters.ts';
import { copyTextWithFallback } from './project-calendar-ics.ts';

export type ChapterWithSpan<C extends Pick<Chapter, 'id' | 'title' | 'startSeconds'> = Chapter> = C & {
  spanSeconds: number | null;
};

export const TALK_TIME_SORTS = ['talkMs', 'questions', 'turns'] as const;
export type TalkTimeSort = (typeof TALK_TIME_SORTS)[number];

export const SPEAKING_STYLE_SORTS = ['wpm', 'fillerShare', 'longestStretch'] as const;
export type SpeakingStyleSort = (typeof SPEAKING_STYLE_SORTS)[number];

export type CatchUpUrgency = 'overdue' | 'today' | 'none';

const RAW_UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const SCRUBBED_UUID_SENTINEL = '\uFFF9';
const URN_UUID_PREFIX_SENTINEL_PATTERN = /(?<![a-z0-9])urn:uuid:[\t ]*\uFFF9/gi;
const ISO_DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const TOC_CLOCK_MAX_SECONDS = 359_999;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeGet(obj: unknown, key: string): unknown {
  if (!isRecord(obj)) return undefined;
  try {
    return obj[key];
  } catch {
    return undefined;
  }
}

function safeRecordList<T>(items: unknown): T[] {
  if (!Array.isArray(items)) return [];
  let len: number;
  try {
    len = items.length;
  } catch {
    return [];
  }
  const out: T[] = [];
  for (let i = 0; i < len; i += 1) {
    if (!(i in items)) continue;
    let entry: unknown;
    try {
      entry = items[i];
    } catch {
      continue;
    }
    if (isRecord(entry)) {
      out.push(entry as T);
    }
  }
  return out;
}

function safeCallMethodString(target: unknown, key: string, ...args: unknown[]): string {
  const fn = safeGet(target, key);
  if (typeof fn !== 'function') return '';
  try {
    const result: unknown = (fn as (...a: unknown[]) => unknown).apply(target, args);
    return typeof result === 'string' ? result : '';
  } catch {
    return '';
  }
}

/** Validates a strict Gregorian `YYYY-MM-DD` calendar date via UTC round-trip. */
export function isValidIsoDay(value: string): boolean {
  if (typeof value !== 'string') return false;
  const match = ISO_DAY_PATTERN.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  probe.setUTCFullYear(year, month - 1, day);
  return (
    Number.isFinite(probe.getTime()) &&
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

function finiteNumberOr(value: number | null | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function finiteNonNegative(value: number | null | undefined): number {
  const numeric = finiteNumberOr(value, 0);
  return numeric <= 0 ? 0 : numeric;
}

function finiteNonNegativeOrNull(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return value === 0 ? 0 : value;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value >= 100) return 100;
  return Math.round(value);
}

function clampUnitShare(value: number | null | undefined): number {
  const numeric = finiteNumberOr(value, 0);
  if (numeric <= 0) return 0;
  if (numeric >= 1) return 1;
  return numeric;
}

function compareDescMetric(a: number | null | undefined, b: number | null | undefined): number {
  const aVal = finiteNonNegativeOrNull(a);
  const bVal = finiteNonNegativeOrNull(b);
  if (aVal === null && bVal === null) return 0;
  if (aVal === null) return 1;
  if (bVal === null) return -1;
  if (bVal > aVal) return 1;
  if (bVal < aVal) return -1;
  return 0;
}

function cleanUnsafeUnicode(value: string): string {
  if (typeof value !== 'string' || value === '') return '';
  let out = '';
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      ch === '\t' ||
      ch === '\n' ||
      ch === '\r' ||
      code === 0x000b ||
      code === 0x000c ||
      code === 0x0085 ||
      code === 0x2028 ||
      code === 0x2029
    ) {
      out += ' ';
      continue;
    }
    const isControl = code < 0x20 || (code >= 0x7f && code <= 0x9f);
    const isLoneSurrogate = code >= 0xd800 && code <= 0xdfff;
    const isBidi =
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069);
    const isInvisible =
      code === 0x00ad ||
      code === 0x034f ||
      code === 0x115f ||
      code === 0x1160 ||
      (code >= 0x180b && code <= 0x180e) ||
      (code >= 0x200b && code <= 0x200d) ||
      (code >= 0x2060 && code <= 0x2065) ||
      (code >= 0x206a && code <= 0x206f) ||
      code === 0x2800 ||
      code === 0x3164 ||
      code === 0xffa0 ||
      code === 0xfeff ||
      (code >= 0xfff9 && code <= 0xfffb) ||
      (code >= 0x1d173 && code <= 0x1d17a);
    const isTag = code >= 0xe0000 && code <= 0xe007f;
    if (!isControl && !isLoneSurrogate && !isBidi && !isInvisible && !isTag) {
      out += ch;
    }
  }
  return out.normalize('NFC');
}

function isEnclosureUuidFiller(ch: string): boolean {
  return ch === ',' || ch === ';' || ch.trim() === '';
}

function collapseSentinelEnclosures(text: string): string {
  const out: string[] = [];
  const stack: Array<{ open: '(' | '[' | '{'; outIdx: number; hasSentinel: boolean; hasOther: boolean }> = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? '';
    if (ch === '(' || ch === '[' || ch === '{') {
      stack.push({ open: ch, outIdx: out.length, hasSentinel: false, hasOther: false });
      out.push(ch);
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      const expectedOpen = ch === ')' ? '(' : ch === ']' ? '[' : '{';
      const top = stack[stack.length - 1];
      if (top !== undefined && top.open === expectedOpen) {
        stack.pop();
        if (top.hasSentinel && !top.hasOther) {
          out.length = top.outIdx;
          out.push(SCRUBBED_UUID_SENTINEL);
          const parent = stack[stack.length - 1];
          if (parent !== undefined) parent.hasSentinel = true;
        } else {
          out.push(ch);
          const parent = stack[stack.length - 1];
          if (parent !== undefined) parent.hasOther = true;
        }
      } else {
        out.push(ch);
        if (top !== undefined) top.hasOther = true;
      }
      continue;
    }
    out.push(ch);
    const top = stack[stack.length - 1];
    if (top !== undefined) {
      if (ch === SCRUBBED_UUID_SENTINEL) top.hasSentinel = true;
      else if (!isEnclosureUuidFiller(ch)) top.hasOther = true;
    }
  }
  return out.join('');
}

function scrubUuidTokens(cleaned: string): string {
  if (cleaned === '') return '';
  let out = cleaned;
  for (;;) {
    let marked = out.replace(RAW_UUID_PATTERN, SCRUBBED_UUID_SENTINEL);
    if (marked === out) return out;
    for (;;) {
      const next = collapseSentinelEnclosures(marked).replace(URN_UUID_PREFIX_SENTINEL_PATTERN, SCRUBBED_UUID_SENTINEL);
      if (next === marked) break;
      marked = next;
    }
    out = marked
      .replace(/([([{])[\t ]*\uFFF9[\t ]*/g, '$1')
      .replace(/(?<![\t ])[\t ]*\uFFF9[\t ]*([)\]}])/g, '$1')
      .replaceAll(SCRUBBED_UUID_SENTINEL, '');
  }
}

function normalizeSpeakerLookupKey(value: string): string {
  return cleanUnsafeUnicode(value).replace(/\s+/gu, ' ').trim();
}

/** Sanitizes inline plain text by stripping unsafe/invisible Unicode and raw UUIDs, normalizing to NFC, and collapsing whitespace. */
export function sanitizeInlineText(value: string | null | undefined): string {
  if (typeof value !== 'string' || value === '') return '';
  const cleaned = cleanUnsafeUnicode(value);
  if (cleaned === '') return '';
  return scrubUuidTokens(cleaned).normalize('NFC').replace(/\s+/gu, ' ').trim();
}

function execCopyDomFallback(value: string): boolean {
  try {
    if (typeof document === 'undefined' || !document.body || typeof document.createElement !== 'function') {
      return false;
    }
    if (typeof document.execCommand !== 'function') return false;
    const previousFocus = document.activeElement as (Element & { focus?: () => void }) | null | undefined;
    const area = document.createElement('textarea');
    if (!area) return false;
    area.value = value;
    area.setAttribute?.('readonly', '');
    if (area.style) {
      area.style.position = 'fixed';
      area.style.left = '-9999px';
      area.style.top = '0';
    }
    document.body.appendChild(area);
    try {
      area.focus?.();
      area.select?.();
      return document.execCommand('copy') === true;
    } finally {
      try {
        document.body.removeChild(area);
      } catch {
        // Ignore DOM cleanup errors if the fallback textarea was already detached.
      }
      try {
        if (previousFocus && previousFocus !== area && typeof previousFocus.focus === 'function') {
          previousFocus.focus();
        }
      } catch {
        // Ignore focus restoration errors on detached or non-focusable elements.
      }
    }
  } catch {
    return false;
  }
}

/**
 * Copies non-empty plain text using `copyPlainText` when `navigator.clipboard.writeText` is available,
 * falling back to `copyTextWithFallback` when the Clipboard API is absent, restricted, or rejects.
 */
export async function copyAnalyticsText(text: string): Promise<boolean> {
  if (typeof text !== 'string' || cleanUnsafeUnicode(text).trim() === '') return false;
  let clipboard: Pick<Clipboard, 'writeText'> | undefined;
  let hasWriteText = false;
  try {
    if (typeof navigator !== 'undefined') {
      const candidate = navigator.clipboard;
      if (candidate && typeof candidate.writeText === 'function') {
        clipboard = candidate;
        hasWriteText = true;
      }
    }
  } catch {
    clipboard = undefined;
    hasWriteText = false;
  }
  if (hasWriteText && clipboard) {
    try {
      const copied = await copyPlainText(text, clipboard);
      if (copied) return true;
    } catch {
      // Fall through to fallback copy.
    }
  }
  try {
    return (await copyTextWithFallback(text)) === true;
  } catch {
    return execCopyDomFallback(text);
  }
}

/** Formats seconds as zero-padded `MM:SS` under an hour or `H:MM:SS` from one hour up (YouTube/Drive/Zalo ready), clamped to [0, 359_999]. */
function formatTocTimestamp(seconds: number): string {
  const whole = Math.min(TOC_CLOCK_MAX_SECONDS, Math.floor(finiteNonNegative(seconds)));
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${two(m)}:${two(s)}`;
}

/** Computes total duration in seconds from already-loaded transcript segments without issuing an extra RPC. */
export function transcriptDurationSeconds(
  segments: readonly Pick<TranscriptSegment, 'endSeconds' | 'stage'>[],
  stage?: 'published' | 'draft',
): number | null {
  let maxEnd = 0;
  for (const seg of safeRecordList<Pick<TranscriptSegment, 'endSeconds' | 'stage'>>(segments)) {
    if (stage !== undefined && safeGet(seg, 'stage') !== stage) continue;
    const endSeconds = safeGet(seg, 'endSeconds');
    if (typeof endSeconds === 'number' && Number.isFinite(endSeconds) && endSeconds > maxEnd) {
      maxEnd = endSeconds;
    }
  }
  return maxEnd > 0 ? maxEnd : null;
}

/**
 * Computes each chapter's duration span (from its start timestamp to the next chapter's start,
 * or to `totalDurationSeconds` for the last chapter when known). Preserves chronological order
 * without mutating the input array.
 */
export function computeChapterSpans<C extends Pick<Chapter, 'id' | 'title' | 'startSeconds'>>(
  chapters: readonly C[],
  totalDurationSeconds?: number | null,
): Array<ChapterWithSpan<C>> {
  const ordered = safeRecordList<C>(chapters)
    .map((chapter, index) => ({
      chapter,
      index,
      start: finiteNonNegativeOrNull(safeGet(chapter, 'startSeconds') as number | null | undefined),
    }))
    .sort((a, b) => {
      if (a.start === null && b.start === null) return a.index - b.index;
      if (a.start === null) return 1;
      if (b.start === null) return -1;
      if (a.start !== b.start) return a.start - b.start;
      return a.index - b.index;
    });

  const knownTotal =
    typeof totalDurationSeconds === 'number' && Number.isFinite(totalDurationSeconds) && totalDurationSeconds > 0
      ? totalDurationSeconds
      : null;

  return ordered.map((entry, idx) => {
    if (entry.start === null) {
      return { ...entry.chapter, spanSeconds: null };
    }
    const next = ordered[idx + 1];
    const end = next && next.start !== null ? next.start : knownTotal;
    if (end === null || !Number.isFinite(end)) {
      return { ...entry.chapter, spanSeconds: null };
    }
    const rawSpan = end - entry.start;
    if (!Number.isFinite(rawSpan) || rawSpan <= 0) {
      return { ...entry.chapter, spanSeconds: null };
    }
    const spanSeconds = Math.round(rawSpan);
    return { ...entry.chapter, spanSeconds: Number.isFinite(spanSeconds) && spanSeconds > 0 ? spanSeconds : null };
  });
}

/** Formats a chapter span in human-readable localized units (seconds under 1 min, else rounded minutes/hours). */
export function formatChapterSpan(
  spanSeconds: number | null,
  labels: {
    seconds: (seconds: number) => string;
    minutes: (minutes: number) => string;
    hours: (hours: number) => string;
    hoursMinutes: (hours: number, minutes: number) => string;
  },
): string | null {
  if (typeof spanSeconds !== 'number' || !Number.isFinite(spanSeconds)) return null;
  const whole = Math.round(spanSeconds);
  if (whole <= 0) return null;
  let raw: string;
  if (whole < 60) {
    raw = safeCallMethodString(labels, 'seconds', whole);
  } else {
    const totalMinutes = Math.round(whole / 60);
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    if (hours === 0) {
      raw = safeCallMethodString(labels, 'minutes', minutes);
    } else {
      raw =
        minutes === 0
          ? safeCallMethodString(labels, 'hours', hours)
          : safeCallMethodString(labels, 'hoursMinutes', hours, minutes);
    }
  }
  const clean = sanitizeInlineText(raw);
  return clean !== '' ? clean : null;
}

/** Filters chapters with Vietnamese diacritic-insensitive word matching. Empty queries keep all chapters. */
export function filterChapters<C extends Pick<Chapter, 'title'>>(chapters: readonly C[], query: string): C[] {
  const safeChapters = safeRecordList<C>(chapters);
  const words = foldSearchText(cleanUnsafeUnicode(query))
    .split(' ')
    .filter((word) => word !== '');
  if (words.length === 0) return safeChapters;
  return safeChapters.filter((chapter) => {
    const rawTitle = safeGet(chapter, 'title');
    const hay = foldSearchText(cleanUnsafeUnicode(typeof rawTitle === 'string' ? rawTitle : ''));
    return words.every((word) => hay.includes(word));
  });
}

/**
 * Formats visible chapters as timestamped Table of Contents plain text (`00:00 Title (5 phút)`),
 * ready to paste into Zalo, Slack, YouTube, or Drive, stripping bidi/control chars and raw UUIDs.
 */
export function formatChaptersToc(
  chapters: readonly Pick<ChapterWithSpan, 'title' | 'startSeconds' | 'spanSeconds'>[],
  options: {
    formatSpan: (spanSeconds: number | null) => string | null;
  },
): string {
  const safeChapters = safeRecordList<Pick<ChapterWithSpan, 'title' | 'startSeconds' | 'spanSeconds'>>(chapters);
  if (safeChapters.length === 0) return '';
  const lines: string[] = [];
  for (const chapter of safeChapters) {
    const title = sanitizeInlineText(safeGet(chapter, 'title') as string | null | undefined);
    if (title === '') continue;
    const time = formatTocTimestamp(safeGet(chapter, 'startSeconds') as number);
    const rawSpan = safeGet(chapter, 'spanSeconds');
    const validSpan = typeof rawSpan === 'number' && Number.isFinite(rawSpan) && rawSpan > 0 ? rawSpan : null;
    const span = validSpan !== null ? sanitizeInlineText(safeCallMethodString(options, 'formatSpan', validSpan)) : '';
    lines.push(span !== '' ? `${time} ${title} (${span})` : `${time} ${title}`);
  }
  return lines.join('\n');
}

/**
 * Deterministically sorts talk-time speaker figures by talk duration, question count, or turn count
 * with stable tie-breaking. Never mutates the input array.
 */
export function sortTalkTimeSpeakers(
  speakers: readonly SpeakerFigure[],
  sortBy: TalkTimeSort,
): SpeakerFigure[] {
  return safeRecordList<SpeakerFigure>(speakers)
    .map((speaker, index) => {
      const rawName = safeGet(speaker, 'speaker');
      return {
        speaker,
        index,
        seconds: safeGet(speaker, 'seconds') as number | null | undefined,
        questions: safeGet(speaker, 'questions') as number | null | undefined,
        turns: safeGet(speaker, 'turns') as number | null | undefined,
        cleanName: typeof rawName === 'string' ? cleanUnsafeUnicode(rawName) : '',
      };
    })
    .sort((a, b) => {
      if (sortBy === 'questions') {
        const byQuestions = compareDescMetric(a.questions, b.questions);
        if (byQuestions !== 0) return byQuestions;
        const bySeconds = compareDescMetric(a.seconds, b.seconds);
        if (bySeconds !== 0) return bySeconds;
        const byTurns = compareDescMetric(a.turns, b.turns);
        if (byTurns !== 0) return byTurns;
      } else if (sortBy === 'turns') {
        const byTurns = compareDescMetric(a.turns, b.turns);
        if (byTurns !== 0) return byTurns;
        const bySeconds = compareDescMetric(a.seconds, b.seconds);
        if (bySeconds !== 0) return bySeconds;
        const byQuestions = compareDescMetric(a.questions, b.questions);
        if (byQuestions !== 0) return byQuestions;
      } else {
        const bySeconds = compareDescMetric(a.seconds, b.seconds);
        if (bySeconds !== 0) return bySeconds;
      }
      const byName = a.cleanName.localeCompare(b.cleanName, 'vi');
      if (byName !== 0) return byName;
      return a.index - b.index;
    })
    .map((entry) => entry.speaker);
}

/**
 * Formats strictly factual talk-time statistics as plain text (zero scoring, zero judgment, zero raw UUIDs).
 */
export function formatTalkTimeSummary(
  speakers: readonly SpeakerFigure[],
  options: {
    percentsBySpeaker: ReadonlyMap<string, number>;
    formatTime: (seconds: number) => string;
    formatRate: (value: number | null) => string;
    labels: {
      title: string;
      speakerFallback: string;
      turns: (count: number) => string;
      longest: (time: string) => string;
      questions: (count: number) => string;
      per10Min: (rate: string) => string;
      factualNote: string;
    };
  },
): string {
  const safeSpeakers = safeRecordList<SpeakerFigure>(speakers);
  if (safeSpeakers.length === 0) return '';
  const labels = safeGet(options, 'labels');
  const fallbackName = sanitizeInlineText(safeGet(labels, 'speakerFallback') as string | null | undefined);
  const percentsBySpeaker = safeGet(options, 'percentsBySpeaker');
  const nfcPercents = new Map<string, number>();
  const cleanPercents = new Map<string, number>();
  if (percentsBySpeaker !== null && typeof percentsBySpeaker === 'object') {
    try {
      const iterFn = (percentsBySpeaker as { [Symbol.iterator]?: unknown })[Symbol.iterator];
      if (typeof iterFn === 'function') {
        for (const entry of percentsBySpeaker as Iterable<unknown>) {
          if (!Array.isArray(entry) || entry.length < 2) continue;
          const key: unknown = entry[0];
          const value: unknown = entry[1];
          if (typeof key !== 'string' || typeof value !== 'number' || !Number.isFinite(value)) continue;
          const nfcKey = key.normalize('NFC');
          if (!nfcPercents.has(nfcKey)) {
            nfcPercents.set(nfcKey, value);
          }
          const cleanKey = normalizeSpeakerLookupKey(key);
          if (cleanKey !== '' && !cleanPercents.has(cleanKey)) {
            cleanPercents.set(cleanKey, value);
          }
        }
      }
    } catch {
      // Ignore malformed or throwing percentsBySpeaker iterables and fall back to speaker shares.
    }
  }
  const rows: string[] = [];
  for (const s of safeSpeakers) {
    const rawSpeakerField = safeGet(s, 'speaker');
    const name = sanitizeInlineText(rawSpeakerField as string | null | undefined) || fallbackName;
    if (name === '') continue;
    const rawSpeaker = typeof rawSpeakerField === 'string' ? rawSpeakerField : null;
    let exactPct: unknown;
    if (rawSpeaker !== null && percentsBySpeaker !== null && typeof percentsBySpeaker === 'object') {
      try {
        const getFn = (percentsBySpeaker as { get?: unknown }).get;
        if (typeof getFn === 'function') {
          exactPct = (getFn as (k: string) => unknown).call(percentsBySpeaker, rawSpeaker);
        }
      } catch {
        exactPct = undefined;
      }
    }
    const nfcSpeaker = rawSpeaker !== null ? rawSpeaker.normalize('NFC') : null;
    const cleanSpeaker = rawSpeaker !== null ? normalizeSpeakerLookupKey(rawSpeaker) : '';
    const mappedPct =
      typeof exactPct === 'number' && Number.isFinite(exactPct)
        ? exactPct
        : nfcSpeaker !== null
          ? (nfcPercents.get(nfcSpeaker) ?? (cleanSpeaker !== '' ? cleanPercents.get(cleanSpeaker) : undefined))
          : undefined;
    const pct = clampPercent(
      mappedPct !== undefined && Number.isFinite(mappedPct)
        ? mappedPct
        : finiteNonNegative(safeGet(s, 'share') as number | null | undefined) * 100,
    );
    const talkTime = sanitizeInlineText(
      safeCallMethodString(options, 'formatTime', finiteNonNegative(safeGet(s, 'seconds') as number | null | undefined)),
    );
    const turns = sanitizeInlineText(
      safeCallMethodString(labels, 'turns', Math.round(finiteNonNegative(safeGet(s, 'turns') as number | null | undefined))),
    );
    const longestTime = sanitizeInlineText(
      safeCallMethodString(
        options,
        'formatTime',
        finiteNonNegative(safeGet(s, 'longestMonologue') as number | null | undefined),
      ),
    );
    const longest = longestTime !== '' ? sanitizeInlineText(safeCallMethodString(labels, 'longest', longestTime)) : '';
    const questions = sanitizeInlineText(
      safeCallMethodString(
        labels,
        'questions',
        Math.round(finiteNonNegative(safeGet(s, 'questions') as number | null | undefined)),
      ),
    );
    const safeRate = finiteNonNegativeOrNull(safeGet(s, 'questionsPer10Min') as number | null | undefined);
    const rateText = safeRate !== null ? sanitizeInlineText(safeCallMethodString(options, 'formatRate', safeRate)) : '';
    const formattedRate = rateText !== '' ? sanitizeInlineText(safeCallMethodString(labels, 'per10Min', rateText)) : '';
    const ratePart = formattedRate !== '' ? ` (${formattedRate})` : '';
    const timePart = talkTime !== '' ? ` (${talkTime})` : '';
    const questionSegment = questions !== '' ? `${questions}${ratePart}` : formattedRate;
    const details = [turns, longest, questionSegment].filter((part) => part !== '');
    rows.push(details.length > 0 ? `- ${name}: ${pct}%${timePart}, ${details.join(', ')}` : `- ${name}: ${pct}%${timePart}`);
  }
  if (rows.length === 0) return '';

  const sections: string[] = [];
  const heading = sanitizeInlineText(safeGet(labels, 'title') as string | null | undefined);
  sections.push(heading !== '' ? [heading, ...rows].join('\n') : rows.join('\n'));
  const note = sanitizeInlineText(safeGet(labels, 'factualNote') as string | null | undefined);
  if (note !== '') sections.push(note);
  return sections.join('\n\n');
}

/**
 * Deterministically sorts speaking-style speaker figures by WPM (null pace always last),
 * filler word share, or longest uninterrupted stretch, with stable tie-breaking. Never mutates input.
 */
export function sortSpeakingStyleSpeakers(
  speakers: readonly SpeakerStyle[],
  sortBy: SpeakingStyleSort,
): SpeakerStyle[] {
  return safeRecordList<SpeakerStyle>(speakers)
    .map((speaker, index) => {
      const rawName = safeGet(speaker, 'speaker');
      return {
        speaker,
        index,
        seconds: safeGet(speaker, 'seconds') as number | null | undefined,
        wordsPerMinute: safeGet(speaker, 'wordsPerMinute') as number | null | undefined,
        fillerWords: safeGet(speaker, 'fillerWords') as number | null | undefined,
        fillerShare: safeGet(speaker, 'fillerShare') as number | null | undefined,
        longestStretchSeconds: safeGet(speaker, 'longestStretchSeconds') as number | null | undefined,
        cleanName: typeof rawName === 'string' ? cleanUnsafeUnicode(rawName) : '',
      };
    })
    .sort((a, b) => {
      if (sortBy === 'fillerShare') {
        const byShare = compareDescMetric(a.fillerShare, b.fillerShare);
        if (byShare !== 0) return byShare;
        const byCount = compareDescMetric(a.fillerWords, b.fillerWords);
        if (byCount !== 0) return byCount;
        const bySeconds = compareDescMetric(a.seconds, b.seconds);
        if (bySeconds !== 0) return bySeconds;
      } else if (sortBy === 'longestStretch') {
        const byStretch = compareDescMetric(a.longestStretchSeconds, b.longestStretchSeconds);
        if (byStretch !== 0) return byStretch;
        const bySeconds = compareDescMetric(a.seconds, b.seconds);
        if (bySeconds !== 0) return bySeconds;
      } else {
        const byWpm = compareDescMetric(a.wordsPerMinute, b.wordsPerMinute);
        if (byWpm !== 0) return byWpm;
        const bySeconds = compareDescMetric(a.seconds, b.seconds);
        if (bySeconds !== 0) return bySeconds;
        const byStretch = compareDescMetric(a.longestStretchSeconds, b.longestStretchSeconds);
        if (byStretch !== 0) return byStretch;
      }
      const byName = a.cleanName.localeCompare(b.cleanName, 'vi');
      if (byName !== 0) return byName;
      return a.index - b.index;
    })
    .map((entry) => entry.speaker);
}

/**
 * Formats strictly factual speaking-style statistics as plain text (zero scoring, zero judgment, zero raw UUIDs).
 */
export function formatSpeakingStyleSummary(
  speakers: readonly SpeakerStyle[],
  options: {
    formatPercent: (share: number) => string;
    formatTime: (seconds: number) => string;
    labels: {
      title: string;
      speakerFallback: string;
      pace: (wpm: number) => string;
      paceNone: string;
      fillers: (count: number, pct: string) => string;
      topFillers: (list: string) => string;
      stretch: (time: string) => string;
      factualNote: string;
    };
  },
): string {
  const safeSpeakers = safeRecordList<SpeakerStyle>(speakers);
  if (safeSpeakers.length === 0) return '';
  const labels = safeGet(options, 'labels');
  const fallbackName = sanitizeInlineText(safeGet(labels, 'speakerFallback') as string | null | undefined);
  const rows: string[] = [];
  for (const s of safeSpeakers) {
    const name = sanitizeInlineText(safeGet(s, 'speaker') as string | null | undefined) || fallbackName;
    if (name === '') continue;
    const safeWpm = finiteNonNegativeOrNull(safeGet(s, 'wordsPerMinute') as number | null | undefined);
    const pace =
      safeWpm === null
        ? sanitizeInlineText(safeGet(labels, 'paceNone') as string | null | undefined)
        : sanitizeInlineText(safeCallMethodString(labels, 'pace', safeWpm));
    const safeFillerWords = Math.round(finiteNonNegative(safeGet(s, 'fillerWords') as number | null | undefined));
    const safeFillerShare = clampUnitShare(safeGet(s, 'fillerShare') as number | null | undefined);
    const formattedPct = sanitizeInlineText(safeCallMethodString(options, 'formatPercent', safeFillerShare));
    const fillers =
      formattedPct !== '' ? sanitizeInlineText(safeCallMethodString(labels, 'fillers', safeFillerWords, formattedPct)) : '';
    const topWords = safeRecordList<{ word?: unknown; count?: unknown }>(safeGet(s, 'fillerTop'))
      .map((entry) => {
        const word = sanitizeInlineText(safeGet(entry, 'word') as string | null | undefined);
        const count = finiteNonNegativeOrNull(safeGet(entry, 'count') as number | null | undefined);
        const wholeCount = count !== null ? Math.round(count) : 0;
        return word !== '' && wholeCount > 0 ? `${word} ×${wholeCount}` : '';
      })
      .filter((part) => part !== '');
    const topLabel =
      topWords.length > 0 ? sanitizeInlineText(safeCallMethodString(labels, 'topFillers', topWords.join(', '))) : '';
    const topPart = topLabel !== '' ? ` (${topLabel})` : '';
    const stretchTime = sanitizeInlineText(
      safeCallMethodString(
        options,
        'formatTime',
        finiteNonNegative(safeGet(s, 'longestStretchSeconds') as number | null | undefined),
      ),
    );
    const stretch = stretchTime !== '' ? sanitizeInlineText(safeCallMethodString(labels, 'stretch', stretchTime)) : '';
    const fillerSegment = fillers !== '' ? `${fillers}${topPart}` : topLabel;
    const parts = [pace, fillerSegment, stretch].filter((part) => part !== '');
    rows.push(parts.length > 0 ? `- ${name}: ${parts.join(', ')}` : `- ${name}`);
  }
  if (rows.length === 0) return '';

  const sections: string[] = [];
  const heading = sanitizeInlineText(safeGet(labels, 'title') as string | null | undefined);
  sections.push(heading !== '' ? [heading, ...rows].join('\n') : rows.join('\n'));
  const note = sanitizeInlineText(safeGet(labels, 'factualNote') as string | null | undefined);
  if (note !== '') sections.push(note);
  return sections.join('\n\n');
}

/**
 * Classifies a catch-up item's Vietnam UTC+7 due-date urgency (`overdue`, `today`, or `none`)
 * against `todayIso` (defaults to `vietnamToday()`, injectable for deterministic tests).
 */
export function classifyCatchUpUrgency(
  item: Pick<CatchUpYourItem, 'whenDate'>,
  todayIso: string = vietnamToday(),
): CatchUpUrgency {
  const day = sanitizeInlineText(safeGet(item, 'whenDate') as string | null | undefined);
  const today = sanitizeInlineText(todayIso);
  if (!isValidIsoDay(day) || !isValidIsoDay(today)) return 'none';
  if (day < today) return 'overdue';
  if (day === today) return 'today';
  return 'none';
}

/**
 * Formats the reader's catch-up checklist as plain text (100% functional with AI off from `yourItems`,
 * optionally appending current-session Vy lines when present and written, clearly labeled,
 * sanitizing bidi/control chars and stripping raw UUIDs).
 */
export function formatCatchUpChecklist(
  items: readonly CatchUpYourItem[],
  options: {
    todayIso?: string | undefined;
    vyAnswer?: CatchUpAnswer | null | undefined;
    labels: {
      title: string;
      yourItemsTitle: string;
      overdue: string;
      today: string;
      duePrefix: string;
      statusAccepted: string;
      statusSuggested: string;
      vyTitle: string;
      vyNote: string;
      citeDecision: (index: number) => string;
      citeItem: string;
    };
  },
): string {
  const labels = safeGet(options, 'labels');
  const rawTodayIso = safeGet(options, 'todayIso');
  const todayIso = rawTodayIso === undefined || rawTodayIso === null ? vietnamToday() : (rawTodayIso as string);
  const sections: string[] = [];

  const itemLines: string[] = [];
  for (const item of safeRecordList<CatchUpYourItem>(items)) {
    const title = sanitizeInlineText(safeGet(item, 'title') as string | null | undefined);
    if (title === '') continue;
    const meta: string[] = [];
    const urgency = classifyCatchUpUrgency(item, todayIso);
    if (urgency === 'overdue') {
      const label = sanitizeInlineText(safeGet(labels, 'overdue') as string | null | undefined);
      if (label !== '') meta.push(label);
    } else if (urgency === 'today') {
      const label = sanitizeInlineText(safeGet(labels, 'today') as string | null | undefined);
      if (label !== '') meta.push(label);
    }
    const rawWhenDate = sanitizeInlineText(safeGet(item, 'whenDate') as string | null | undefined);
    const validWhenDate = isValidIsoDay(rawWhenDate) ? rawWhenDate : '';
    const rawWhen = sanitizeInlineText(safeGet(item, 'when') as string | null | undefined);
    const validWhen = ISO_DAY_PATTERN.test(rawWhen) && !isValidIsoDay(rawWhen) ? '' : rawWhen;
    const due = validWhenDate !== '' ? validWhenDate : validWhen;
    if (due !== '') {
      const duePrefix = sanitizeInlineText(safeGet(labels, 'duePrefix') as string | null | undefined);
      meta.push(duePrefix !== '' ? `${duePrefix}: ${due}` : due);
    }
    const who = sanitizeInlineText(safeGet(item, 'who') as string | null | undefined);
    if (who !== '') meta.push(who);
    const statusLabel = sanitizeInlineText(
      (safeGet(item, 'status') === 'accepted'
        ? safeGet(labels, 'statusAccepted')
        : safeGet(labels, 'statusSuggested')) as string | null | undefined,
    );
    if (statusLabel !== '') meta.push(statusLabel);
    itemLines.push(meta.length > 0 ? `- [ ] ${title} (${meta.join(' | ')})` : `- [ ] ${title}`);
  }

  if (itemLines.length > 0) {
    const heading = sanitizeInlineText(safeGet(labels, 'yourItemsTitle') as string | null | undefined);
    sections.push(heading !== '' ? [`${heading}:`, ...itemLines].join('\n') : itemLines.join('\n'));
  }

  const vy = safeGet(options, 'vyAnswer');
  if (isRecord(vy) && safeGet(vy, 'state') === 'written') {
    const rawVyLines = safeRecordList<CatchUpAnswer['lines'][number]>(safeGet(vy, 'lines'));
    const vyLines: string[] = [];
    for (const line of rawVyLines) {
      const text = sanitizeInlineText(safeGet(line, 'text') as string | null | undefined);
      if (text === '') continue;
      let citeLabel = '';
      const cite = safeGet(line, 'cite');
      const citeKind = safeGet(cite, 'kind');
      if (citeKind === 'decision') {
        const citeIndex = safeGet(cite, 'index');
        if (typeof citeIndex === 'number' && Number.isInteger(citeIndex) && citeIndex >= 0) {
          citeLabel = sanitizeInlineText(safeCallMethodString(labels, 'citeDecision', citeIndex));
        }
      } else if (citeKind === 'item') {
        citeLabel = sanitizeInlineText(safeGet(labels, 'citeItem') as string | null | undefined);
      }
      vyLines.push(citeLabel !== '' ? `- ${text} (${citeLabel})` : `- ${text}`);
    }
    if (vyLines.length > 0) {
      const vyHeading = sanitizeInlineText(safeGet(labels, 'vyTitle') as string | null | undefined);
      const vyNote = sanitizeInlineText(safeGet(labels, 'vyNote') as string | null | undefined);
      const block = [
        ...(vyHeading !== '' ? [vyHeading] : []),
        ...(vyNote !== '' ? [vyNote] : []),
        ...vyLines,
      ];
      sections.push(block.join('\n'));
    }
  }

  if (sections.length === 0) return '';
  const title = sanitizeInlineText(safeGet(labels, 'title') as string | null | undefined);
  return title !== '' ? [title, ...sections].join('\n\n') : sections.join('\n\n');
}
