// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic helpers for the Meetings Translation, Pre-Share Safety & Outbound Delivery Workbench (#9877):
// control/bidi-safe plain-text formatters with raw-UUID scrubbing, translation review filtering,
// transcript batch progress math, pre-share flag category counts/filtering/checklist copy,
// Slack/Teams channel reconciliation/filtering and exact message copy, and Zalo overdue reminder
// sorting, search, days-overdue calculation, and AI-off copy fallback. Zero AI, zero extra RPCs.
import {
  SHARE_CHECK_CATEGORIES,
  chatMessageText,
  type ChatMessage,
  type ChatPreviewChannel,
  type MeetingChatKind,
  type ShareCheckCategory,
  type ShareCheckFlag,
  type TranscriptTranslationStatus,
  type TranslationSegment,
  type Translations,
} from '@ludy/kernel-contract';
import { foldSearchText } from './meeting-series-workbench.ts';
import { copyText, type CopyEnv } from './minutes-link.ts';
import { copyTextWithFallback } from './project-calendar-ics.ts';

const RAW_UUID_PATTERN = /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/gi;
const PAREN_UUID_PATTERN = /\(\s*(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])\s*\)/gi;
const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const VN_OFFSET_MS = 7 * 60 * 60 * 1000;
const DAY_MS = 86_400_000;

interface ParsedIsoDay {
  year: number;
  month: number;
  day: number;
  yearStr: string;
  monthStr: string;
  dayStr: string;
  vnMidnightMs: number;
}

export const TRANSLATION_REVIEW_FILTERS = ['all', 'needs_review'] as const;
export type TranslationReviewFilter = (typeof TRANSLATION_REVIEW_FILTERS)[number];

export const CHAT_CHANNEL_KIND_FILTERS = ['all', 'slack', 'teams'] as const;
export type ChatChannelKindFilter = (typeof CHAT_CHANNEL_KIND_FILTERS)[number];

export type ShareCheckCategoryFilter = 'all' | ShareCheckCategory;

export interface TranslationOriginalLike {
  summary: string;
  decisions: readonly string[];
  items: ReadonlyArray<{ id: string; title: string }>;
}

export interface TranslationSegmentSummary {
  total: number;
  ok: number;
  marked: number;
  refused: number;
  needsReview: number;
}

export interface TranscriptProgressMetrics {
  percent: number;
  chunksDone: number;
  chunksTotal: number;
  translated: number;
  remaining: number;
  stale: number;
  totalLines: number;
}

export interface ReminderOverdueItemLike {
  itemId: string;
  title: string;
  dueOn: string;
}

// ---------------------------------------------------------------------------
// Sanitization & Clipboard
// ---------------------------------------------------------------------------

function stripUnsafeChars(value: string, preserveNewline: boolean): string {
  const normalized = value.toWellFormed().replace(/\r\n?/g, '\n');
  let out = '';
  for (const ch of normalized) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === '\n' || code === 0x2028 || code === 0x2029) {
      out += preserveNewline ? '\n' : ' ';
      continue;
    }
    if (ch === '\t') {
      out += ' ';
      continue;
    }
    const isControl = code < 0x20 || (code >= 0x7f && code <= 0x9f);
    const isBidi =
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069);
    const isInvisibleFormat =
      code === 0x00ad ||
      code === 0x200b ||
      code === 0x200c ||
      code === 0x2060 ||
      code === 0xfeff;
    if (!isControl && !isBidi && !isInvisibleFormat) {
      out += ch;
    }
  }
  return out;
}

/** Strips C0/C1 controls, Unicode bidi/invisible format chars, lone surrogates, and (by default) raw UUIDs from a single-line string. */
export function sanitizeDeliveryInline(
  value: string | null | undefined,
  options: { stripUuids?: boolean } = {},
): string {
  if (typeof value !== 'string' || value === '') return '';
  const stripped = stripUnsafeChars(value, false);
  if (options.stripUuids === false) {
    return stripped.replace(/ {2,}/g, ' ').trim();
  }
  return stripped.replace(PAREN_UUID_PATTERN, '').replace(RAW_UUID_PATTERN, '').replace(/\s+/g, ' ').trim();
}

/**
 * Strips C0/C1 controls, Unicode bidi/invisible format chars, lone surrogates, and (by default) raw UUIDs while
 * preserving intentional newlines and leading indentation.
 */
export function sanitizeDeliveryMultiline(
  value: string | null | undefined,
  options: { stripUuids?: boolean } = {},
): string {
  if (typeof value !== 'string' || value === '') return '';
  const stripUuids = options.stripUuids !== false;
  const stripped = stripUnsafeChars(value, true);
  return stripped
    .split('\n')
    .map((line) => {
      const indentMatch = /^ +/.exec(line);
      const indent = indentMatch ? indentMatch[0] : '';
      let body = line.slice(indent.length);
      if (stripUuids) {
        body = body.replace(PAREN_UUID_PATTERN, '').replace(RAW_UUID_PATTERN, '');
      }
      body = body.replace(/ {2,}/g, ' ').trimEnd();
      return body === '' ? '' : `${indent}${body}`;
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Copies non-empty plain text using `copyText` when a custom environment is injected (tests) or
 * `copyTextWithFallback` in the browser (Clipboard API first, then `execCommand('copy')`).
 */
export async function copyDeliveryText(text: string, env?: CopyEnv): Promise<boolean> {
  if (typeof text !== 'string' || text.trim() === '') return false;
  try {
    if (env !== undefined) {
      return (await copyText(text, env)) === true;
    }
    return (await copyTextWithFallback(text)) === true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 1. Summary Translation Workbench
// ---------------------------------------------------------------------------

/** True when a translated segment was refused or carries one or more verification marks. */
export function isTranslationSegmentNeedsReview(segment: Pick<TranslationSegment, 'state' | 'codes'>): boolean {
  return segment.state === 'refused' || segment.codes.length > 0;
}

/** Counts translated segments aligned with the displayed summary, decisions, and items. */
export function summarizeTranslationSegments(
  translation: Pick<Translations['translations'][number], 'segments'>,
  original: TranslationOriginalLike,
): TranslationSegmentSummary {
  const byKey = new Map<string, TranslationSegment>(translation.segments.map((s) => [s.key, s]));
  const keys: string[] = ['summary', ...original.decisions.map((_, i) => `decision:${i}`), ...original.items.map((item) => `item:${item.id}`)];
  let total = 0;
  let ok = 0;
  let marked = 0;
  let refused = 0;
  for (const key of keys) {
    const seg = byKey.get(key);
    if (!seg) continue;
    total += 1;
    if (seg.state === 'refused') {
      refused += 1;
    } else if (seg.codes.length > 0) {
      marked += 1;
    } else {
      ok += 1;
    }
  }
  return { total, ok, marked, refused, needsReview: refused + marked };
}

export interface FormatTranslatedSummaryInput {
  translation: Pick<Translations['translations'][number], 'stale' | 'segments'>;
  original: TranslationOriginalLike;
  labels: {
    header: string;
    staleNote?: string | undefined;
    decisionsHeading: string;
    itemsHeading: string;
    refusedNote: string;
    markLabel: (code: string) => string | null;
    privateNote: string;
  };
}

/**
 * Formats a member's machine-translated summary as control/bidi-safe plain text with an explicit machine-translation
 * header, refused/mark annotations, private note, and zero internal UUIDs.
 */
export function formatTranslatedSummaryCopy(input: FormatTranslatedSummaryInput): string {
  const byKey = new Map<string, TranslationSegment>(input.translation.segments.map((s) => [s.key, s]));
  const refusedNote = sanitizeDeliveryInline(input.labels.refusedNote);

  const renderSegment = (key: string, originalText: string, multiline: boolean): string | null => {
    const seg = byKey.get(key);
    if (!seg) return null;
    if (seg.state === 'refused') {
      const cleanOrig = multiline ? sanitizeDeliveryMultiline(originalText) : sanitizeDeliveryInline(originalText);
      if (cleanOrig === '') return refusedNote !== '' ? `(${refusedNote})` : null;
      return refusedNote !== '' ? `${cleanOrig} (${refusedNote})` : cleanOrig;
    }
    const cleanText = multiline ? sanitizeDeliveryMultiline(seg.text) : sanitizeDeliveryInline(seg.text);
    const marks = seg.codes
      .map((code) => sanitizeDeliveryInline(input.labels.markLabel(code)))
      .filter((label) => label !== '');
    if (cleanText === '' && marks.length === 0) return null;
    return marks.length > 0 ? `${cleanText} [${marks.join('; ')}]`.trim() : cleanText;
  };

  const summaryLine = renderSegment('summary', input.original.summary, true);
  const decisionLines = input.original.decisions.flatMap((d, i) => {
    const line = renderSegment(`decision:${i}`, d, false);
    return line !== null ? [`- ${line}`] : [];
  });
  const itemLines = input.original.items.flatMap((item) => {
    const line = renderSegment(`item:${item.id}`, item.title, false);
    return line !== null ? [`- ${line}`] : [];
  });

  if (summaryLine === null && decisionLines.length === 0 && itemLines.length === 0) {
    return '';
  }

  const blocks: string[] = [];
  const headerLines = [
    sanitizeDeliveryInline(input.labels.header),
    ...(input.translation.stale && input.labels.staleNote ? [sanitizeDeliveryInline(input.labels.staleNote)] : []),
  ].filter((line) => line !== '');
  if (headerLines.length > 0) blocks.push(headerLines.join('\n'));

  if (summaryLine !== null) blocks.push(summaryLine);
  if (decisionLines.length > 0) {
    const heading = sanitizeDeliveryInline(input.labels.decisionsHeading);
    blocks.push(heading !== '' ? [heading, ...decisionLines].join('\n') : decisionLines.join('\n'));
  }
  if (itemLines.length > 0) {
    const heading = sanitizeDeliveryInline(input.labels.itemsHeading);
    blocks.push(heading !== '' ? [heading, ...itemLines].join('\n') : itemLines.join('\n'));
  }

  const privateNote = sanitizeDeliveryInline(input.labels.privateNote);
  if (privateNote !== '') blocks.push(privateNote);
  return blocks.join('\n\n');
}

// ---------------------------------------------------------------------------
// 2. Transcript Translation Progress
// ---------------------------------------------------------------------------

function nonNegativeFiniteInt(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** Computes clamped progressbar metrics (0..100) from transcript translation status counters. */
export function computeTranscriptProgress(
  status: Pick<TranscriptTranslationStatus, 'chunksDone' | 'chunksTotal' | 'translated' | 'remaining' | 'stale' | 'lines'>,
): TranscriptProgressMetrics {
  const chunksTotal = nonNegativeFiniteInt(status.chunksTotal);
  const chunksDone = nonNegativeFiniteInt(status.chunksDone);
  const translated = nonNegativeFiniteInt(status.translated);
  const remaining = nonNegativeFiniteInt(status.remaining);
  const stale = nonNegativeFiniteInt(status.stale);
  const totalLines = nonNegativeFiniteInt(status.lines);

  let percent = 0;
  if (remaining === 0 && (translated > 0 || stale > 0 || (chunksTotal > 0 && chunksDone >= chunksTotal))) {
    percent = 100;
  } else if (chunksTotal > 0) {
    percent = Math.round((Math.min(chunksDone, chunksTotal) / chunksTotal) * 100);
  } else if (translated > 0 || remaining > 0) {
    const totalTranslatedAndRemaining = translated + remaining;
    percent = Number.isFinite(totalTranslatedAndRemaining)
      ? Math.round((translated / totalTranslatedAndRemaining) * 100)
      : Math.round(((translated / 2) / (translated / 2 + remaining / 2)) * 100);
  }
  percent = Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : 0;

  return { percent, chunksDone, chunksTotal, translated, remaining, stale, totalLines };
}

// ---------------------------------------------------------------------------
// 3. Pre-Share Safety Check Workbench
// ---------------------------------------------------------------------------

const KNOWN_SHARE_CHECK_CATEGORIES: Record<ShareCheckCategory, true> = {
  internal_price: true,
  people_hr: true,
  about_person: true,
  internal_plan: true,
  other: true,
};

function normalizeShareCheckCategory(category: unknown): ShareCheckCategory {
  return typeof category === 'string' && Object.hasOwn(KNOWN_SHARE_CHECK_CATEGORIES, category)
    ? (category as ShareCheckCategory)
    : 'other';
}

/** Counts flagged lines by category plus `all`, routing unknown or prototype-key categories safely to `other`. */
export function countShareCheckFlagsByCategory(
  flags: readonly Pick<ShareCheckFlag, 'category'>[],
): Record<ShareCheckCategoryFilter, number> {
  const counts: Record<ShareCheckCategoryFilter, number> = {
    all: flags.length,
    internal_price: 0,
    people_hr: 0,
    about_person: 0,
    internal_plan: 0,
    other: 0,
  };
  for (const flag of flags) {
    counts[normalizeShareCheckCategory(flag.category)] += 1;
  }
  return counts;
}

/** Returns the deterministic category list present in `flags`, ordered by `SHARE_CHECK_CATEGORIES`. */
export function presentShareCheckCategories(
  flags: readonly Pick<ShareCheckFlag, 'category'>[],
): ShareCheckCategory[] {
  const counts = countShareCheckFlagsByCategory(flags);
  return SHARE_CHECK_CATEGORIES.filter((category) => counts[category] > 0);
}

/** Filters pre-share flagged lines by category (`'all'` or a specific `ShareCheckCategory`). */
export function filterShareCheckFlags<T extends Pick<ShareCheckFlag, 'category'>>(
  flags: readonly T[],
  filter: ShareCheckCategoryFilter,
): T[] {
  if (filter === 'all') return [...flags];
  return flags.filter((flag) => normalizeShareCheckCategory(flag.category) === filter);
}

export interface FormatShareCheckChecklistInput {
  flags: readonly ShareCheckFlag[];
  labels: {
    header: string;
    lineLabel: (n: number) => string;
    kindLabel: (kind: ShareCheckFlag['kind']) => string;
    categoryLabel: (category: ShareCheckCategory) => string;
    note?: string | undefined;
  };
}

/** Formats flagged pre-share lines as a control/bidi-safe plain-text review checklist with zero raw UUIDs. */
export function formatShareCheckChecklistCopy(input: FormatShareCheckChecklistInput): string {
  const itemLines: string[] = [];
  for (const flag of input.flags) {
    const cleanText = sanitizeDeliveryInline(flag.text);
    if (cleanText === '') continue;
    const meta = [
      sanitizeDeliveryInline(input.labels.lineLabel(flag.n)),
      sanitizeDeliveryInline(input.labels.kindLabel(flag.kind)),
      sanitizeDeliveryInline(input.labels.categoryLabel(flag.category)),
    ].filter((part) => part !== '');
    itemLines.push(meta.length > 0 ? `- [${meta.join(' | ')}] ${cleanText}` : `- ${cleanText}`);
  }
  if (itemLines.length === 0) return '';
  const blocks: string[] = [];
  const header = sanitizeDeliveryInline(input.labels.header);
  if (header !== '') blocks.push(header);
  blocks.push(itemLines.join('\n'));
  const note = sanitizeDeliveryInline(input.labels.note);
  if (note !== '') blocks.push(note);
  return blocks.join('\n\n');
}

// ---------------------------------------------------------------------------
// 4. Slack / Teams Outbound Delivery Workbench
// ---------------------------------------------------------------------------

/**
 * Reconciles the currently selected channel ID against a freshly loaded `preview.channels` list.
 * Matches trimmed IDs case-insensitively while returning the canonical `matched.id`, ignores blank/whitespace
 * channel IDs, never keeps a deleted/stale channel ID selected, and never guesses when multiple channels exist.
 */
export function reconcileSelectedChannelId(
  currentId: string | null,
  channels: readonly Pick<ChatPreviewChannel, 'id'>[],
): string | null {
  const validChannels = channels.filter((c) => typeof c.id === 'string' && c.id.trim() !== '');
  if (validChannels.length === 0) return null;
  const normalizedCurrent = typeof currentId === 'string' ? currentId.trim().toLowerCase() : '';
  if (normalizedCurrent !== '') {
    const matched = validChannels.find((c) => c.id.trim().toLowerCase() === normalizedCurrent);
    if (matched) return matched.id;
  }
  if (validChannels.length === 1) {
    return validChannels[0]?.id ?? null;
  }
  return null;
}

/** Counts chat channels by platform kind (`all`, `slack`, `teams`). */
export function countChatChannelsByKind(
  channels: readonly Pick<ChatPreviewChannel, 'kind'>[],
): Record<ChatChannelKindFilter, number> {
  let slack = 0;
  let teams = 0;
  for (const channel of channels) {
    if (channel.kind === 'slack') slack += 1;
    else if (channel.kind === 'teams') teams += 1;
  }
  return { all: channels.length, slack, teams };
}

/** Filters Slack/Teams channels by kind and Vietnamese-folded token query across label and host. */
export function filterChatChannels<T extends Pick<ChatPreviewChannel, 'kind' | 'label' | 'host'>>(
  channels: readonly T[],
  kindFilter: ChatChannelKindFilter,
  query: string,
): T[] {
  const byKind = kindFilter === 'all' ? [...channels] : channels.filter((c) => c.kind === (kindFilter as MeetingChatKind));
  const tokens = foldSearchText(query)
    .split(' ')
    .filter((token) => token !== '');
  if (tokens.length === 0) return byKind;
  return byKind.filter((channel) => {
    const hay = `${foldSearchText(channel.label)} ${foldSearchText(channel.host)}`.trim();
    return hay !== '' && tokens.every((token) => hay.includes(token));
  });
}

function sanitizeSafeHttpUrl(link: string | null): string {
  if (typeof link !== 'string') return '';
  const cleanLink = stripUnsafeChars(link, false).trim();
  if (cleanLink === '' || /\s/.test(cleanLink)) return '';
  try {
    const parsed = new URL(cleanLink);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    if (parsed.username !== '' || parsed.password !== '') return '';
    return parsed.href;
  } catch {
    return '';
  }
}

/**
 * Formats the exact Slack/Teams minutes message (`chatMessageText(message, link)`) for 1-click plain-text copy:
 * strips control/bidi/invisible characters everywhere, scrubs raw UUIDs from prose lines, and keeps only validated
 * credential-free `http:`/`https:` meeting URLs clickable.
 */
export function formatChatMessageCopy(message: ChatMessage, link: string | null): string {
  const body = sanitizeDeliveryMultiline(chatMessageText(message, null), { stripUuids: true });
  const safeLink = sanitizeSafeHttpUrl(link);
  if (safeLink === '') return body;
  const fullLines = chatMessageText(message, safeLink).split('\n');
  const linkLine = stripUnsafeChars(fullLines[fullLines.length - 1] ?? '', false).trim();
  if (body === '') return linkLine;
  return linkLine !== '' ? `${body}\n\n${linkLine}` : body;
}

// ---------------------------------------------------------------------------
// 5. Zalo Overdue Reminder Workbench
// ---------------------------------------------------------------------------

function parseValidIsoDay(value: string): ParsedIsoDay | null {
  if (typeof value !== 'string') return null;
  const match = ISO_DAY_RE.exec(value);
  if (!match) return null;
  const [, yearStr, monthStr, dayStr] = match;
  if (!yearStr || !monthStr || !dayStr) return null;
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (year < 100) probe.setUTCFullYear(year, month - 1, day);
  const utcMs = probe.getTime();
  if (
    !Number.isFinite(utcMs) ||
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return {
    year,
    month,
    day,
    yearStr,
    monthStr,
    dayStr,
    vnMidnightMs: utcMs - VN_OFFSET_MS,
  };
}

/** Whole days since the due day began in Vietnam (UTC+7); returns 0 for invalid Gregorian dates, invalid `now`, or future due dates. */
export function computeDaysOverdue(dueOn: string, now: Date = new Date()): number {
  const nowMs = now instanceof Date ? now.getTime() : Number.NaN;
  if (!Number.isFinite(nowMs)) return 0;
  const parsed = parseValidIsoDay(dueOn);
  if (!parsed) return 0;
  const diffDays = Math.floor((nowMs - parsed.vnMidnightMs) / DAY_MS);
  return Number.isFinite(diffDays) && diffDays > 0 ? diffDays : 0;
}

/** Sorts overdue reminder items most-overdue-first, breaking ties by earliest valid `dueOn` then original index. */
export function sortReminderItemsByOverdue<T extends Pick<ReminderOverdueItemLike, 'dueOn'>>(
  items: readonly T[],
  now: Date = new Date(),
): T[] {
  const nowMs = now instanceof Date ? now.getTime() : Number.NaN;
  const finiteNow = Number.isFinite(nowMs);
  return items
    .map((item, index) => {
      const parsed = parseValidIsoDay(item.dueOn);
      const rawLate =
        finiteNow && parsed !== null
          ? Math.floor((nowMs - parsed.vnMidnightMs) / DAY_MS)
          : 0;
      return {
        item,
        index,
        late: Number.isFinite(rawLate) && rawLate > 0 ? rawLate : 0,
        validKey: parsed ? `${parsed.yearStr}-${parsed.monthStr}-${parsed.dayStr}` : null,
      };
    })
    .sort((a, b) => {
      if (b.late !== a.late) return b.late - a.late;
      if (a.validKey !== null && b.validKey !== null) {
        if (a.validKey !== b.validKey) return a.validKey < b.validKey ? -1 : 1;
      } else if (a.validKey !== null || b.validKey !== null) {
        return a.validKey !== null ? -1 : 1;
      }
      return a.index - b.index;
    })
    .map((entry) => entry.item);
}

/** Filters overdue reminder items by Vietnamese-folded token query across title and valid due date (`YYYY-MM-DD` / `DD/MM/YYYY`). */
export function filterReminderItems<T extends Pick<ReminderOverdueItemLike, 'title' | 'dueOn'>>(
  items: readonly T[],
  query: string,
): T[] {
  const tokens = foldSearchText(query)
    .split(' ')
    .filter((token) => token !== '');
  if (tokens.length === 0) return [...items];
  return items.filter((item) => {
    const parsed = parseValidIsoDay(item.dueOn);
    const displayDay = parsed ? `${parsed.dayStr}/${parsed.monthStr}/${parsed.yearStr}` : '';
    const rawDueOn = typeof item.dueOn === 'string' ? item.dueOn : '';
    const hay = `${foldSearchText(item.title)} ${foldSearchText(rawDueOn)} ${foldSearchText(displayDay)}`.trim();
    return hay !== '' && tokens.every((token) => hay.includes(token));
  });
}

/** Sanitizes the composed Zalo reminder draft for 1-click plain-text copy fallback (control/bidi-safe, zero raw UUIDs). */
export function formatReminderDraftCopy(draftText: string): string {
  return sanitizeDeliveryMultiline(draftText, { stripUuids: true });
}
