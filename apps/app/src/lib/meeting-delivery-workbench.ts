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

const RAW_UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const SCRUBBED_UUID_SENTINEL = '\uFFF9';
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
// Runtime Guards
// ---------------------------------------------------------------------------

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeProp(obj: unknown, key: string): unknown {
  if (!isObjectRecord(obj)) return undefined;
  try {
    return obj[key];
  } catch {
    return undefined;
  }
}

function safeArray<T>(items: unknown): T[] {
  if (!Array.isArray(items)) return [];
  let len: number;
  try {
    len = items.length;
  } catch {
    return [];
  }
  const out: T[] = [];
  for (let i = 0; i < len; i += 1) {
    try {
      out.push(items[i] as T);
    } catch {
      // Skip elements whose getter throws.
    }
  }
  return out;
}

function safeRecordEntries<T>(items: unknown): T[] {
  if (!Array.isArray(items)) return [];
  let len: number;
  try {
    len = items.length;
  } catch {
    return [];
  }
  const out: T[] = [];
  for (let i = 0; i < len; i += 1) {
    let entry: unknown;
    try {
      entry = items[i];
    } catch {
      continue;
    }
    if (isObjectRecord(entry)) {
      out.push(entry as T);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Sanitization & Clipboard
// ---------------------------------------------------------------------------

function stripUnsafeChars(value: string, preserveNewline: boolean): string {
  if (typeof value !== 'string' || value === '') return '';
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
      code === 0x034f ||
      code === 0x115f ||
      code === 0x1160 ||
      code === 0x180e ||
      code === 0x200b ||
      code === 0x200c ||
      (code >= 0x2060 && code <= 0x2064) ||
      code === 0x3164 ||
      code === 0xfeff ||
      code === 0xffa0 ||
      (code >= 0xfff9 && code <= 0xfffc) ||
      (code >= 0xe0000 && code <= 0xe007f);
    if (!isControl && !isBidi && !isInvisibleFormat) {
      out += ch;
    }
  }
  return out.normalize('NFC');
}

function isParenUuidFiller(ch: string): boolean {
  return ch === ',' || ch === ';' || ch.trim() === '';
}

function collapseSentinelParens(text: string): string {
  const out: string[] = [];
  const stack: Array<{ outIdx: number; hasSentinel: boolean; hasOther: boolean }> = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? '';
    if (ch === '(') {
      stack.push({ outIdx: out.length, hasSentinel: false, hasOther: false });
      out.push(ch);
      continue;
    }
    if (ch === ')') {
      const frame = stack.pop();
      if (frame !== undefined && frame.hasSentinel && !frame.hasOther) {
        out.length = frame.outIdx;
        out.push(SCRUBBED_UUID_SENTINEL);
        const parent = stack[stack.length - 1];
        if (parent !== undefined) parent.hasSentinel = true;
      } else {
        out.push(ch);
        const parent = stack[stack.length - 1];
        if (parent !== undefined) parent.hasOther = true;
      }
      continue;
    }
    out.push(ch);
    const top = stack[stack.length - 1];
    if (top !== undefined) {
      if (ch === SCRUBBED_UUID_SENTINEL) top.hasSentinel = true;
      else if (!isParenUuidFiller(ch)) top.hasOther = true;
    }
  }
  return out.join('');
}

function scrubUuidTokens(strippedText: string): string {
  if (strippedText === '') return '';
  let out = strippedText;
  for (;;) {
    const marked = out.replace(RAW_UUID_PATTERN, SCRUBBED_UUID_SENTINEL);
    if (marked === out) return out;
    out = collapseSentinelParens(marked).replaceAll(SCRUBBED_UUID_SENTINEL, '');
  }
}

/** Strips C0/C1 controls, Unicode bidi/invisible format/tag chars, lone surrogates, and (by default) raw/embedded UUIDs from a single-line NFC string. */
export function sanitizeDeliveryInline(
  value: string | null | undefined,
  options?: { stripUuids?: boolean } | null,
): string {
  if (typeof value !== 'string' || value === '') return '';
  const stripped = stripUnsafeChars(value, false);
  if (options?.stripUuids === false) {
    return stripped.replace(/ {2,}/g, ' ').trim();
  }
  return scrubUuidTokens(stripped).replace(/\s+/g, ' ').trim();
}

/**
 * Strips C0/C1 controls, Unicode bidi/invisible format/tag chars, lone surrogates, and (by default) raw/embedded UUIDs while
 * normalizing to NFC and preserving intentional newlines and leading indentation.
 */
export function sanitizeDeliveryMultiline(
  value: string | null | undefined,
  options?: { stripUuids?: boolean } | null,
): string {
  if (typeof value !== 'string' || value === '') return '';
  const stripUuids = options?.stripUuids !== false;
  const stripped = stripUnsafeChars(value, true);
  return stripped
    .split('\n')
    .map((line) => {
      const indentMatch = /^ +/.exec(line);
      const indent = indentMatch ? indentMatch[0] : '';
      let body = line.slice(indent.length);
      if (stripUuids) {
        body = scrubUuidTokens(body);
      }
      body = body.replace(/ {2,}/g, ' ').trim();
      return body === '' ? '' : `${indent}${body}`;
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Copies non-empty plain text using `copyText` when a custom environment is injected (tests) or
 * `copyTextWithFallback` in the browser (Clipboard API first, then `execCommand('copy')`).
 * Rejects whitespace-only and invisible-only strings without invoking clipboard APIs.
 */
export async function copyDeliveryText(text: string, env?: CopyEnv): Promise<boolean> {
  if (typeof text !== 'string') return false;
  if (stripUnsafeChars(text, false).replace(/\u200D/g, '').trim() === '') return false;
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

function normalizeTranslationKey(key: unknown): string {
  if (typeof key !== 'string') return '';
  const trimmed = key.trim();
  if (trimmed === '') return '';
  if (trimmed.toLowerCase().startsWith('item:')) {
    const rawId = trimmed.slice(5).trim();
    return rawId === '' ? '' : `item:${rawId.toLowerCase()}`;
  }
  return trimmed;
}

/** True when a translated segment was refused or carries one or more verification marks. */
export function isTranslationSegmentNeedsReview(segment: Pick<TranslationSegment, 'state' | 'codes'>): boolean {
  if (!isObjectRecord(segment)) return false;
  if (safeProp(segment, 'state') === 'refused') return true;
  return safeArray<unknown>(safeProp(segment, 'codes')).length > 0;
}

/** Counts translated segments aligned with the displayed summary, decisions, and items. */
export function summarizeTranslationSegments(
  translation: Pick<Translations['translations'][number], 'segments'>,
  original: TranslationOriginalLike,
): TranslationSegmentSummary {
  if (!isObjectRecord(translation) || !isObjectRecord(original)) {
    return { total: 0, ok: 0, marked: 0, refused: 0, needsReview: 0 };
  }
  const byKey = new Map<string, TranslationSegment>();
  for (const seg of safeRecordEntries<TranslationSegment>(safeProp(translation, 'segments'))) {
    const normKey = normalizeTranslationKey(safeProp(seg, 'key'));
    if (normKey !== '') {
      byKey.set(normKey, seg);
    }
  }
  const decisions = safeArray<unknown>(safeProp(original, 'decisions'));
  const items = safeRecordEntries<{ id?: unknown; title?: unknown }>(safeProp(original, 'items'));
  const keys: string[] = ['summary'];
  for (let i = 0; i < decisions.length; i += 1) {
    keys.push(`decision:${i}`);
  }
  for (const item of items) {
    const rawId = safeProp(item, 'id');
    if (typeof rawId === 'string' && rawId.trim() !== '') {
      keys.push(`item:${rawId.trim().toLowerCase()}`);
    }
  }
  let total = 0;
  let ok = 0;
  let marked = 0;
  let refused = 0;
  for (const key of keys) {
    const seg = byKey.get(key);
    if (!seg) continue;
    total += 1;
    if (safeProp(seg, 'state') === 'refused') {
      refused += 1;
    } else if (safeArray<unknown>(safeProp(seg, 'codes')).length > 0) {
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
  if (!isObjectRecord(input)) return '';
  let translation: unknown;
  try {
    translation = input.translation;
  } catch {
    return '';
  }
  const original = safeProp(input, 'original');
  if (!isObjectRecord(translation) || !isObjectRecord(original)) return '';
  const labels = safeProp(input, 'labels');

  const byKey = new Map<string, TranslationSegment>();
  for (const seg of safeRecordEntries<TranslationSegment>(safeProp(translation, 'segments'))) {
    const normKey = normalizeTranslationKey(safeProp(seg, 'key'));
    if (normKey !== '') {
      byKey.set(normKey, seg);
    }
  }

  const rawRefusedNote = safeProp(labels, 'refusedNote');
  const refusedNote = sanitizeDeliveryInline(typeof rawRefusedNote === 'string' ? rawRefusedNote : '');
  const rawMarkLabel = safeProp(labels, 'markLabel');
  const safeMarkLabel = (code: unknown): string => {
    if (typeof rawMarkLabel !== 'function' || typeof code !== 'string') return '';
    try {
      const resolved: unknown = (rawMarkLabel as (this: unknown, value: string) => unknown).call(labels, code);
      return typeof resolved === 'string' ? sanitizeDeliveryInline(resolved) : '';
    } catch {
      return '';
    }
  };

  const renderSegment = (key: string, originalText: unknown, multiline: boolean): string | null => {
    const seg = byKey.get(key);
    if (!seg) return null;
    if (safeProp(seg, 'state') === 'refused') {
      const origStr = typeof originalText === 'string' ? originalText : '';
      const cleanOrig = multiline ? sanitizeDeliveryMultiline(origStr) : sanitizeDeliveryInline(origStr);
      if (cleanOrig === '') return refusedNote !== '' ? `(${refusedNote})` : null;
      return refusedNote !== '' ? `${cleanOrig} (${refusedNote})` : cleanOrig;
    }
    const rawSegText = safeProp(seg, 'text');
    const segStr = typeof rawSegText === 'string' ? rawSegText : '';
    const cleanText = multiline ? sanitizeDeliveryMultiline(segStr) : sanitizeDeliveryInline(segStr);
    const marks = safeArray<unknown>(safeProp(seg, 'codes'))
      .map((code) => safeMarkLabel(code))
      .filter((label) => label !== '');
    if (cleanText === '' && marks.length === 0) return null;
    return marks.length > 0 ? `${cleanText} [${marks.join('; ')}]`.trim() : cleanText;
  };

  const summaryLine = renderSegment('summary', safeProp(original, 'summary'), true);
  const decisionLines = safeArray<unknown>(safeProp(original, 'decisions')).flatMap((d, i) => {
    const line = renderSegment(`decision:${i}`, d, false);
    return line !== null ? [`- ${line}`] : [];
  });
  const itemLines = safeRecordEntries<{ id?: unknown; title?: unknown }>(safeProp(original, 'items')).flatMap(
    (item) => {
      const rawId = safeProp(item, 'id');
      if (typeof rawId !== 'string' || rawId.trim() === '') return [];
      const line = renderSegment(`item:${rawId.trim().toLowerCase()}`, safeProp(item, 'title'), false);
      return line !== null ? [`- ${line}`] : [];
    },
  );

  if (summaryLine === null && decisionLines.length === 0 && itemLines.length === 0) {
    return '';
  }

  const blocks: string[] = [];
  const rawHeader = safeProp(labels, 'header');
  const rawStaleNote = safeProp(labels, 'staleNote');
  const headerLines = [
    sanitizeDeliveryInline(typeof rawHeader === 'string' ? rawHeader : ''),
    ...(Boolean(safeProp(translation, 'stale')) && typeof rawStaleNote === 'string'
      ? [sanitizeDeliveryInline(rawStaleNote)]
      : []),
  ].filter((line) => line !== '');
  if (headerLines.length > 0) blocks.push(headerLines.join('\n'));

  if (summaryLine !== null) blocks.push(summaryLine);
  if (decisionLines.length > 0) {
    const rawDecisionsHeading = safeProp(labels, 'decisionsHeading');
    const heading = sanitizeDeliveryInline(typeof rawDecisionsHeading === 'string' ? rawDecisionsHeading : '');
    blocks.push(heading !== '' ? [heading, ...decisionLines].join('\n') : decisionLines.join('\n'));
  }
  if (itemLines.length > 0) {
    const rawItemsHeading = safeProp(labels, 'itemsHeading');
    const heading = sanitizeDeliveryInline(typeof rawItemsHeading === 'string' ? rawItemsHeading : '');
    blocks.push(heading !== '' ? [heading, ...itemLines].join('\n') : itemLines.join('\n'));
  }

  const rawPrivateNote = safeProp(labels, 'privateNote');
  const privateNote = sanitizeDeliveryInline(typeof rawPrivateNote === 'string' ? rawPrivateNote : '');
  if (privateNote !== '') blocks.push(privateNote);
  return blocks.join('\n\n');
}

// ---------------------------------------------------------------------------
// 2. Transcript Translation Progress
// ---------------------------------------------------------------------------

function nonNegativeFiniteInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** Computes clamped progressbar metrics (0..100) from transcript translation status counters. */
export function computeTranscriptProgress(
  status: Pick<TranscriptTranslationStatus, 'chunksDone' | 'chunksTotal' | 'translated' | 'remaining' | 'stale' | 'lines'>,
): TranscriptProgressMetrics {
  if (!isObjectRecord(status)) {
    return { percent: 0, chunksDone: 0, chunksTotal: 0, translated: 0, remaining: 0, stale: 0, totalLines: 0 };
  }
  const chunksTotal = nonNegativeFiniteInt(safeProp(status, 'chunksTotal'));
  const chunksDone = nonNegativeFiniteInt(safeProp(status, 'chunksDone'));
  const translated = nonNegativeFiniteInt(safeProp(status, 'translated'));
  const remaining = nonNegativeFiniteInt(safeProp(status, 'remaining'));
  const stale = nonNegativeFiniteInt(safeProp(status, 'stale'));
  const totalLines = nonNegativeFiniteInt(safeProp(status, 'lines'));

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

const KNOWN_SHARE_CHECK_KINDS: Record<ShareCheckFlag['kind'], true> = {
  summary: true,
  decision: true,
  item: true,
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
  const validFlags = safeRecordEntries<Pick<ShareCheckFlag, 'category'>>(flags);
  const counts: Record<ShareCheckCategoryFilter, number> = {
    all: validFlags.length,
    internal_price: 0,
    people_hr: 0,
    about_person: 0,
    internal_plan: 0,
    other: 0,
  };
  for (const flag of validFlags) {
    counts[normalizeShareCheckCategory(safeProp(flag, 'category'))] += 1;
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
  const validFlags = safeRecordEntries<T>(flags);
  if (filter === 'all') return validFlags;
  if (typeof filter !== 'string' || !Object.hasOwn(KNOWN_SHARE_CHECK_CATEGORIES, filter)) return [];
  return validFlags.filter((flag) => normalizeShareCheckCategory(safeProp(flag, 'category')) === filter);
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
  if (!isObjectRecord(input)) return '';
  const validFlags = safeRecordEntries<ShareCheckFlag>(safeProp(input, 'flags'));
  if (validFlags.length === 0) return '';
  const labels = safeProp(input, 'labels');
  const rawLineLabel = safeProp(labels, 'lineLabel');
  const rawKindLabel = safeProp(labels, 'kindLabel');
  const rawCategoryLabel = safeProp(labels, 'categoryLabel');

  const callLabel = <A>(fn: unknown, arg: A): string => {
    if (typeof fn !== 'function') return '';
    try {
      const resolved: unknown = (fn as (this: unknown, value: A) => unknown).call(labels, arg);
      return typeof resolved === 'string' ? sanitizeDeliveryInline(resolved) : '';
    } catch {
      return '';
    }
  };

  const itemLines: string[] = [];
  for (const flag of validFlags) {
    const rawText = safeProp(flag, 'text');
    const cleanText = sanitizeDeliveryInline(typeof rawText === 'string' ? rawText : '');
    if (cleanText === '') continue;
    const rawN = safeProp(flag, 'n');
    const lineNo = typeof rawN === 'number' && Number.isFinite(rawN) ? Math.floor(rawN) : 0;
    const linePart = lineNo > 0 ? callLabel(rawLineLabel, lineNo) : '';
    const rawKind = safeProp(flag, 'kind');
    const kindPart =
      typeof rawKind === 'string' && Object.hasOwn(KNOWN_SHARE_CHECK_KINDS, rawKind)
        ? callLabel(rawKindLabel, rawKind as ShareCheckFlag['kind'])
        : '';
    const normalizedCategory = normalizeShareCheckCategory(safeProp(flag, 'category'));
    const categoryPart = callLabel(rawCategoryLabel, normalizedCategory);
    const meta = [linePart, kindPart, categoryPart].filter((part) => part !== '');
    itemLines.push(meta.length > 0 ? `- [${meta.join(' | ')}] ${cleanText}` : `- ${cleanText}`);
  }
  if (itemLines.length === 0) return '';
  const blocks: string[] = [];
  const rawHeader = safeProp(labels, 'header');
  const header = sanitizeDeliveryInline(typeof rawHeader === 'string' ? rawHeader : '');
  if (header !== '') blocks.push(header);
  blocks.push(itemLines.join('\n'));
  const rawNote = safeProp(labels, 'note');
  const note = sanitizeDeliveryInline(typeof rawNote === 'string' ? rawNote : '');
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
  const validIds: Array<{ raw: string; norm: string }> = [];
  for (const channel of safeRecordEntries<Pick<ChatPreviewChannel, 'id'>>(channels)) {
    const id = safeProp(channel, 'id');
    if (typeof id === 'string') {
      const norm = id.trim().toLowerCase();
      if (norm !== '') validIds.push({ raw: id, norm });
    }
  }
  if (validIds.length === 0) return null;
  const normalizedCurrent = typeof currentId === 'string' ? currentId.trim().toLowerCase() : '';
  if (normalizedCurrent !== '') {
    const matched = validIds.find((entry) => entry.norm === normalizedCurrent);
    if (matched) return matched.raw;
  }
  if (validIds.length === 1) {
    return validIds[0]?.raw ?? null;
  }
  return null;
}

/** Counts chat channels by platform kind (`all`, `slack`, `teams`). */
export function countChatChannelsByKind(
  channels: readonly Pick<ChatPreviewChannel, 'kind'>[],
): Record<ChatChannelKindFilter, number> {
  let slack = 0;
  let teams = 0;
  for (const channel of safeRecordEntries<Pick<ChatPreviewChannel, 'kind'>>(channels)) {
    const kind = safeProp(channel, 'kind');
    if (kind === 'slack') slack += 1;
    else if (kind === 'teams') teams += 1;
  }
  return { all: slack + teams, slack, teams };
}

/** Filters Slack/Teams channels by kind and Vietnamese-folded token query across label and host. */
export function filterChatChannels<T extends Pick<ChatPreviewChannel, 'kind' | 'label' | 'host'>>(
  channels: readonly T[],
  kindFilter: ChatChannelKindFilter,
  query: string,
): T[] {
  const validChannels = safeRecordEntries<T>(channels).filter((c) => {
    const kind = safeProp(c, 'kind');
    return kind === 'slack' || kind === 'teams';
  });
  const byKind =
    kindFilter === 'all'
      ? validChannels
      : kindFilter === 'slack' || kindFilter === 'teams'
        ? validChannels.filter((c) => safeProp(c, 'kind') === (kindFilter as MeetingChatKind))
        : [];
  const tokens = foldSearchText(typeof query === 'string' ? query : '')
    .split(' ')
    .filter((token) => token !== '');
  if (tokens.length === 0) return byKind;
  return byKind.filter((channel) => {
    const rawLabel = safeProp(channel, 'label');
    const rawHost = safeProp(channel, 'host');
    const hay = `${foldSearchText(typeof rawLabel === 'string' ? rawLabel : '')} ${foldSearchText(typeof rawHost === 'string' ? rawHost : '')}`.trim();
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

function normalizeChatMessage(message: unknown): ChatMessage | null {
  if (!isObjectRecord(message)) return null;
  const rawLang = safeProp(message, 'lang');
  const lang: 'vi' | 'en' = rawLang === 'en' ? 'en' : 'vi';
  const rawTitle = safeProp(message, 'title');
  const title = typeof rawTitle === 'string' ? rawTitle : '';
  const rawDay = safeProp(message, 'day');
  const day = typeof rawDay === 'string' ? rawDay : '';
  const rawSummary = safeProp(message, 'summary');
  const summary = typeof rawSummary === 'string' ? rawSummary : '';
  const decisions = safeArray<unknown>(safeProp(message, 'decisions')).filter(
    (d): d is string => typeof d === 'string',
  );
  const items = safeRecordEntries<ChatMessage['items'][number]>(safeProp(message, 'items'))
    .map((item) => {
      const itemTitle = safeProp(item, 'title');
      const who = safeProp(item, 'who');
      const when = safeProp(item, 'when');
      return {
        title: typeof itemTitle === 'string' ? itemTitle : '',
        who: typeof who === 'string' ? who : '',
        when: typeof when === 'string' ? when : '',
      };
    })
    .filter((item) => item.title !== '' || item.who !== '' || item.when !== '');
  if (title === '' && day === '' && summary === '' && decisions.length === 0 && items.length === 0) {
    return null;
  }
  return {
    v: 1,
    lang,
    title,
    day,
    summary,
    decisions,
    items,
  };
}

/**
 * Formats the exact Slack/Teams minutes message (`chatMessageText(message, link)`) for 1-click plain-text copy:
 * strips control/bidi/invisible characters everywhere, scrubs raw/embedded UUIDs from prose lines, and keeps only validated
 * credential-free `http:`/`https:` meeting URLs clickable.
 */
export function formatChatMessageCopy(message: ChatMessage, link: string | null): string {
  const safeMessage = normalizeChatMessage(message);
  if (safeMessage === null) return '';
  let rawBody: string;
  try {
    rawBody = chatMessageText(safeMessage, null);
  } catch {
    return '';
  }
  let cleanedRawBody = rawBody;
  if (safeMessage.day === '' && safeMessage.lang === 'vi') {
    const syntheticDayPrefix = `${safeMessage.title}\n//`;
    if (
      rawBody === syntheticDayPrefix ||
      rawBody.startsWith(`${syntheticDayPrefix}\n`)
    ) {
      cleanedRawBody = `${safeMessage.title}${rawBody.slice(syntheticDayPrefix.length)}`;
    }
  }
  const body = sanitizeDeliveryMultiline(cleanedRawBody, { stripUuids: true });
  const safeLink = sanitizeSafeHttpUrl(link);
  if (safeLink === '') return body;
  let fullLines: string[];
  try {
    fullLines = chatMessageText(safeMessage, safeLink).split('\n');
  } catch {
    return body;
  }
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
  const validItems = safeRecordEntries<T>(items);
  if (validItems.length === 0) return [];
  const nowMs = now instanceof Date ? now.getTime() : Number.NaN;
  const finiteNow = Number.isFinite(nowMs);
  return validItems
    .map((item, index) => {
      const rawDueOn = safeProp(item, 'dueOn');
      const parsed = typeof rawDueOn === 'string' ? parseValidIsoDay(rawDueOn) : null;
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
  const validItems = safeRecordEntries<T>(items);
  if (validItems.length === 0) return [];
  const tokens = foldSearchText(typeof query === 'string' ? query : '')
    .split(' ')
    .filter((token) => token !== '');
  if (tokens.length === 0) return validItems;
  return validItems.filter((item) => {
    const rawDueOn = safeProp(item, 'dueOn');
    const dueOnStr = typeof rawDueOn === 'string' ? rawDueOn : '';
    const parsed = parseValidIsoDay(dueOnStr);
    const displayDay = parsed ? `${parsed.dayStr}/${parsed.monthStr}/${parsed.yearStr}` : '';
    const rawTitle = safeProp(item, 'title');
    const titleStr = typeof rawTitle === 'string' ? rawTitle : '';
    const hay = `${foldSearchText(titleStr)} ${foldSearchText(dueOnStr)} ${foldSearchText(displayDay)}`.trim();
    return hay !== '' && tokens.every((token) => hay.includes(token));
  });
}

/** Sanitizes the composed Zalo reminder draft for 1-click plain-text copy fallback (control/bidi-safe, zero raw UUIDs). */
export function formatReminderDraftCopy(draftText: string): string {
  return sanitizeDeliveryMultiline(draftText, { stripUuids: true });
}
