// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic helpers for External Share Governance, Bilingual Minutes Publisher & Follow-Up Reply Triage Workbench (#9807):
// public minutes link status counts/filtering (per-meeting & org-wide with strict canOpenMeeting title/views hiding),
// one-time invite message formatting, bilingual version completion & review filtering, sanitized reader copy,
// follow-up email reply triage counts/filtering & sanitized checklist/status copy, and Zalo draft bulk selection,
// character budget metering, and sanitized copy fallback. Zero AI, zero extra RPCs, zero token persistence.
import {
  MEETING_ZALO_DRAFT_MAX,
  type FollowupReplies,
  type FollowupReplyCheckAnswer,
  type MinutesLinkItem,
  type MinutesVersion,
  type OrgMinutesLinkItem,
  type TranslationSegment,
} from '@ludy/kernel-contract';
import { foldSearchText, scrubIds } from './meeting-series-workbench.ts';

const RAW_UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const SCRUBBED_UUID_SENTINEL = '\uFFF9';
const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:([Zz])|([+-])(\d{2})(?::?(\d{2}))?)$/;

/** Threshold for links expiring within 48 hours (milliseconds). */
export const LINK_EXPIRING_SOON_MS = 48 * 60 * 60 * 1000;

export const MINUTES_LINK_FILTERS = ['all', 'live', 'viewed', 'never_viewed', 'expiring_soon', 'ended'] as const;
export type MinutesLinkFilter = (typeof MINUTES_LINK_FILTERS)[number];

export const VERSION_SEGMENT_FILTERS = ['all', 'missing', 'needs_review'] as const;
export type VersionSegmentFilter = (typeof VERSION_SEGMENT_FILTERS)[number];

export const FOLLOWUP_RECIPIENT_FILTERS = ['all', 'replied', 'awaiting'] as const;
export type FollowupRecipientFilter = (typeof FOLLOWUP_RECIPIENT_FILTERS)[number];

export const FOLLOWUP_VY_ITEM_FILTERS = ['all', 'confirmed', 'disputed', 'no_word'] as const;
export type FollowupVyItemFilter = (typeof FOLLOWUP_VY_ITEM_FILTERS)[number];

export type ZaloBudgetTone = 'ok' | 'near' | 'over';

export interface ZaloBudgetMeter {
  length: number;
  max: number;
  remaining: number;
  percent: number;
  tone: ZaloBudgetTone;
}

export interface VersionCompletionSummary {
  total: number;
  filled: number;
  missing: number;
  refused: number;
  flagged: number;
  needsReview: number;
}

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

function safeOwnProp(obj: unknown, key: string): unknown {
  if (!isObjectRecord(obj)) return undefined;
  try {
    if (!Object.hasOwn(obj, key)) return undefined;
    return obj[key];
  } catch {
    return undefined;
  }
}

function safeHasKey(obj: unknown, key: string): boolean | null {
  if (!isObjectRecord(obj)) return false;
  try {
    return key in obj;
  } catch {
    return null;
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

function stripUnsafeChars(value: string, keepNewlines: boolean): string {
  if (typeof value !== 'string' || value === '') return '';
  const normalized = value.replace(/\r\n?/g, '\n');
  let out = '';
  for (const ch of normalized) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === '\n' || code === 0x0085 || code === 0x2028 || code === 0x2029) {
      out += keepNewlines ? '\n' : ' ';
      continue;
    }
    if (ch === '\t') {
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
    const isInvisibleFormat =
      code === 0x00ad ||
      code === 0x034f ||
      code === 0x115f ||
      code === 0x1160 ||
      code === 0x17b4 ||
      code === 0x17b5 ||
      (code >= 0x180b && code <= 0x180e) ||
      code === 0x200b ||
      code === 0x200c ||
      code === 0x200d ||
      (code >= 0x2060 && code <= 0x2064) ||
      code === 0x2800 ||
      code === 0x3164 ||
      code === 0xfeff ||
      code === 0xffa0 ||
      (code >= 0xfff9 && code <= 0xfffb) ||
      (code >= 0xe0000 && code <= 0xe007f);
    if (!isControl && !isLoneSurrogate && !isBidi && !isInvisibleFormat) {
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

function sanitizeInlineText(value: unknown): string {
  if (typeof value !== 'string' || value === '') return '';
  const cleaned = scrubUuidTokens(stripUnsafeChars(value, false));
  return scrubIds(cleaned);
}

/**
 * Strips ASCII/C1 control characters, lone surrogates, Unicode bidi/invisible format/filler/tag characters, and
 * raw/embedded/parenthesized UUIDs while normalizing to NFC and preserving intentional line breaks and indentation.
 * Used for multi-line plain-text copies and per-segment Copy original draft fills.
 */
export function sanitizeShareCopyText(value: string): string {
  if (typeof value !== 'string' || value === '') return '';
  const stripped = stripUnsafeChars(value, true);
  return stripped
    .split('\n')
    .map((line) => {
      const indentMatch = /^ +/.exec(line);
      const indent = indentMatch ? indentMatch[0] : '';
      const body = scrubUuidTokens(line.slice(indent.length))
        .replace(/ {2,}/g, ' ')
        .trim();
      return body === '' ? '' : `${indent}${body}`;
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ---------------------------------------------------------------------------
// 1. Public Minutes Links & Org Governance
// ---------------------------------------------------------------------------
type MinutesLinkLike =
  | Pick<MinutesLinkItem, 'state' | 'expiresAt' | 'views' | 'firstViewedAt'>
  | Pick<OrgMinutesLinkItem, 'canOpenMeeting' | 'expiresAt' | 'views' | 'firstViewedAt'>;

function normalizeNowMs(nowMs: number): number {
  return typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
}

function parseStrictIsoTimestamp(value: string): number | null {
  if (typeof value !== 'string') return null;
  const match = ISO_TIMESTAMP_RE.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] !== undefined ? Number(match[6]) : 0;
  const ms = match[7] !== undefined ? Number(match[7].slice(0, 3).padEnd(3, '0')) : 0;

  if (
    year < 1 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null;
  }

  let offsetMs = 0;
  if (match[8] === undefined) {
    const offsetSign = match[9] === '-' ? -1 : 1;
    const offsetHour = Number(match[10]);
    const offsetMin = match[11] !== undefined ? Number(match[11]) : 0;
    if (offsetHour > 23 || offsetMin > 59) return null;
    offsetMs = offsetSign * (offsetHour * 60 + offsetMin) * 60 * 1000;
  }

  const probe = new Date(Date.UTC(year, month - 1, day, hour, minute, second, ms));
  if (year < 100) {
    probe.setUTCFullYear(year, month - 1, day);
  }
  const wallUtcMs = probe.getTime();
  if (
    !Number.isFinite(wallUtcMs) ||
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day ||
    probe.getUTCHours() !== hour ||
    probe.getUTCMinutes() !== minute ||
    probe.getUTCSeconds() !== second ||
    probe.getUTCMilliseconds() !== ms
  ) {
    return null;
  }

  const instantMs = wallUtcMs - offsetMs;
  return Number.isFinite(instantMs) ? instantMs : null;
}

function isLinkEnded(item: MinutesLinkLike, nowMs: number): boolean {
  if (!isObjectRecord(item)) return true;
  const hasState = safeHasKey(item, 'state');
  if (hasState === null) return true;
  if (hasState && safeProp(item, 'state') !== 'live') return true;
  const expiresAt = safeProp(item, 'expiresAt');
  if (typeof expiresAt !== 'string') return true;
  const expiresMs = parseStrictIsoTimestamp(expiresAt);
  return expiresMs === null || expiresMs <= nowMs;
}

function isLinkExpiringSoon(item: MinutesLinkLike, nowMs: number): boolean {
  if (isLinkEnded(item, nowMs)) return false;
  const expiresAt = safeProp(item, 'expiresAt');
  if (typeof expiresAt !== 'string') return false;
  const expiresMs = parseStrictIsoTimestamp(expiresAt);
  return expiresMs !== null && expiresMs > nowMs && expiresMs - nowMs <= LINK_EXPIRING_SOON_MS;
}

function isValidLinkViews(views: unknown): views is number {
  return typeof views === 'number' && Number.isFinite(views) && views >= 0;
}

function hasFirstViewedAt(firstViewedAt: unknown): boolean {
  return typeof firstViewedAt === 'string' && parseStrictIsoTimestamp(firstViewedAt) !== null;
}

function canReadLinkViews(item: MinutesLinkLike): boolean {
  if (!isObjectRecord(item)) return false;
  const hasCanOpen = safeHasKey(item, 'canOpenMeeting');
  if (hasCanOpen === null) return false;
  if (hasCanOpen && safeProp(item, 'canOpenMeeting') !== true) return false;
  return isValidLinkViews(safeProp(item, 'views'));
}

function isLinkViewed(item: MinutesLinkLike): boolean {
  if (!canReadLinkViews(item)) return false;
  const views = safeProp(item, 'views');
  if (!isValidLinkViews(views)) return false;
  return views > 0 || hasFirstViewedAt(safeProp(item, 'firstViewedAt'));
}

function isLinkNeverViewed(item: MinutesLinkLike): boolean {
  if (!canReadLinkViews(item)) return false;
  const views = safeProp(item, 'views');
  return isValidLinkViews(views) && views === 0 && !hasFirstViewedAt(safeProp(item, 'firstViewedAt'));
}

/** Counts public minutes links by governance bucket while never fabricating view status for unreadable org links. */
export function countMinutesLinks(
  items: readonly MinutesLinkLike[],
  nowMs: number = Date.now(),
): Record<MinutesLinkFilter, number> {
  const validItems = safeRecordEntries<MinutesLinkLike>(items);
  const safeNowMs = normalizeNowMs(nowMs);
  let live = 0;
  let viewed = 0;
  let never_viewed = 0;
  let expiring_soon = 0;
  let ended = 0;
  for (const item of validItems) {
    if (isLinkEnded(item, safeNowMs)) ended += 1;
    else live += 1;
    if (isLinkViewed(item)) viewed += 1;
    if (isLinkNeverViewed(item)) never_viewed += 1;
    if (isLinkExpiringSoon(item, safeNowMs)) expiring_soon += 1;
  }
  return { all: validItems.length, live, viewed, never_viewed, expiring_soon, ended };
}

/** Filters per-meeting or org-wide minutes links by status bucket. */
export function filterMinutesLinks<T extends MinutesLinkLike>(
  items: readonly T[],
  filter: MinutesLinkFilter,
  nowMs: number = Date.now(),
): T[] {
  const validItems = safeRecordEntries<T>(items);
  const safeNowMs = normalizeNowMs(nowMs);
  if (filter === 'all') return validItems;
  if (filter === 'live') return validItems.filter((item) => !isLinkEnded(item, safeNowMs));
  if (filter === 'viewed') return validItems.filter((item) => isLinkViewed(item));
  if (filter === 'never_viewed') return validItems.filter((item) => isLinkNeverViewed(item));
  if (filter === 'expiring_soon') return validItems.filter((item) => isLinkExpiringSoon(item, safeNowMs));
  if (filter === 'ended') return validItems.filter((item) => isLinkEnded(item, safeNowMs));
  return [];
}

/**
 * Filters org-wide live links by status bucket and diacritic-insensitive query across meeting title and creator name.
 * Strictly respects `canOpenMeeting`: hidden titles are never matched or exposed in search.
 */
export function filterOrgMinutesLinks<
  T extends Pick<OrgMinutesLinkItem, 'canOpenMeeting' | 'meetingTitle' | 'createdByName' | 'expiresAt' | 'views' | 'firstViewedAt'>,
>(items: readonly T[], filter: MinutesLinkFilter, query: string, nowMs: number = Date.now()): T[] {
  const byStatus = filterMinutesLinks(items, filter, normalizeNowMs(nowMs));
  if (typeof query !== 'string') return byStatus;
  const words = foldSearchText(stripUnsafeChars(query, false))
    .split(' ')
    .filter((w) => w !== '');
  if (words.length === 0) return byStatus;
  return byStatus.filter((item) => {
    const canOpen = safeProp(item, 'canOpenMeeting') === true;
    const rawTitle = canOpen ? safeProp(item, 'meetingTitle') : undefined;
    const safeTitle = typeof rawTitle === 'string' ? foldSearchText(stripUnsafeChars(rawTitle, false)) : '';
    const rawCreator = safeProp(item, 'createdByName');
    const creator = typeof rawCreator === 'string' ? foldSearchText(stripUnsafeChars(rawCreator, false)) : '';
    const hay = `${safeTitle} ${creator}`.trim();
    return hay !== '' && words.every((w) => hay.includes(w));
  });
}

function sanitizeSafeHttpUrl(url: unknown): string {
  if (typeof url !== 'string') return '';
  const cleanUrl = stripUnsafeChars(url, false).trim();
  if (cleanUrl === '' || /\s/.test(cleanUrl)) return '';
  try {
    const parsed = new URL(cleanUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    if (parsed.username !== '' || parsed.password !== '') return '';
    return parsed.href;
  } catch {
    return '';
  }
}

/**
 * Formats a one-time share link + expiry invite message for pasting into chat/email.
 * Never persists the token; accepts only credential-free `http:`/`https:` URLs, strips control/bidi/invisible
 * characters from every line, and scrubs raw UUIDs from prose lines.
 */
export function formatMinutesLinkInviteMessage(args: {
  url: string;
  labels: { intro: string; expiresLine: string };
}): string {
  if (!isObjectRecord(args)) return '';
  const safeUrl = sanitizeSafeHttpUrl(safeProp(args, 'url'));
  if (safeUrl === '') return '';
  const labels = safeProp(args, 'labels');
  const lines = [
    sanitizeInlineText(safeProp(labels, 'intro')),
    safeUrl,
    sanitizeInlineText(safeProp(labels, 'expiresLine')),
  ].filter((line) => line !== '');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// 2. Bilingual Minutes Version Publisher & Reader
// ---------------------------------------------------------------------------
function readDraftText(draft: unknown, key: string, normalizedKey: string): string {
  const direct = safeOwnProp(draft, key);
  if (typeof direct === 'string') return direct;
  if (normalizedKey !== key) {
    const fallback = safeOwnProp(draft, normalizedKey);
    if (typeof fallback === 'string') return fallback;
  }
  return '';
}

function hasVisibleDraftText(draft: unknown, key: string, normalizedKey: string): boolean {
  return stripUnsafeChars(readDraftText(draft, key, normalizedKey), false).trim() !== '';
}

function normalizeUniqueSegments<S extends { key: string }>(
  segments: unknown,
): Array<{ segment: S; key: string; normalizedKey: string }> {
  const entries = safeRecordEntries<S>(segments);
  const seen = new Set<string>();
  const out: Array<{ segment: S; key: string; normalizedKey: string }> = [];
  for (const segment of entries) {
    const rawKey = safeProp(segment, 'key');
    if (typeof rawKey !== 'string') continue;
    const normalizedKey = stripUnsafeChars(rawKey, false).trim();
    if (normalizedKey === '' || seen.has(normalizedKey)) continue;
    seen.add(normalizedKey);
    out.push({ segment, key: rawKey, normalizedKey });
  }
  return out;
}

interface SafeTranslationMeta {
  refused: boolean;
  flagged: boolean;
}

function indexTranslatedMeta(translated: unknown): Map<string, SafeTranslationMeta> {
  const byKey = new Map<string, SafeTranslationMeta>();
  for (const entry of safeRecordEntries<Pick<TranslationSegment, 'key' | 'state' | 'codes'>>(translated)) {
    const rawKey = safeProp(entry, 'key');
    if (typeof rawKey !== 'string') continue;
    const normalizedKey = stripUnsafeChars(rawKey, false).trim();
    if (normalizedKey === '') continue;
    const state = safeProp(entry, 'state');
    const codes = safeProp(entry, 'codes');
    const refused = state === 'refused';
    const flagged = !refused && Array.isArray(codes) && safeArray<unknown>(codes).length > 0;
    byKey.set(normalizedKey, { refused, flagged });
  }
  return byKey;
}

/** Summarizes segment completion and Vy review flags (`filled`, `missing`, `refused`, `flagged`, `needsReview`). */
export function summarizeVersionSegments(
  segments: readonly { key: string }[],
  draft: Readonly<Record<string, string>>,
  translated: readonly Pick<TranslationSegment, 'key' | 'state' | 'codes'>[] = [],
): VersionCompletionSummary {
  const uniqueSegments = normalizeUniqueSegments(segments);
  const byKey = indexTranslatedMeta(translated);
  let filled = 0;
  let missing = 0;
  let refused = 0;
  let flagged = 0;
  let needsReview = 0;
  for (const { key, normalizedKey } of uniqueSegments) {
    if (hasVisibleDraftText(draft, key, normalizedKey)) filled += 1;
    else missing += 1;
    const tr = byKey.get(normalizedKey);
    const isRefused = tr?.refused === true;
    const isFlagged = tr?.flagged === true;
    if (isRefused) refused += 1;
    if (isFlagged) flagged += 1;
    if (isRefused || isFlagged) needsReview += 1;
  }
  return { total: uniqueSegments.length, filled, missing, refused, flagged, needsReview };
}

/** Filters bilingual publisher segments by completion or Vy review state. */
export function filterVersionSegments<S extends { key: string }>(
  segments: readonly S[],
  filter: VersionSegmentFilter,
  draft: Readonly<Record<string, string>>,
  translated: readonly Pick<TranslationSegment, 'key' | 'state' | 'codes'>[] = [],
): S[] {
  const uniqueSegments = normalizeUniqueSegments<S>(segments);
  if (filter === 'all') return uniqueSegments.map((entry) => entry.segment);
  if (filter === 'missing') {
    return uniqueSegments
      .filter((entry) => !hasVisibleDraftText(draft, entry.key, entry.normalizedKey))
      .map((entry) => entry.segment);
  }
  if (filter === 'needs_review') {
    const byKey = indexTranslatedMeta(translated);
    return uniqueSegments
      .filter((entry) => {
        const tr = byKey.get(entry.normalizedKey);
        return tr !== undefined && (tr.refused || tr.flagged);
      })
      .map((entry) => entry.segment);
  }
  return [];
}

/** Formats a published second-language minutes version as sanitized plain text for reader copy. */
export function formatPublishedMinutesVersionCopy(
  version: Pick<MinutesVersion, 'segments'>,
  original: { decisions: readonly string[]; items: readonly { id: string; title: string }[] },
  labels: { heading: string; decisions: string; items: string; note: string },
): string {
  const rawSegments = safeRecordEntries<{ key?: unknown; text?: unknown }>(safeProp(version, 'segments'));
  if (rawSegments.length === 0) return '';
  const byKey = new Map<string, string>();
  let maxDecisionIdx = -1;
  for (const seg of rawSegments) {
    const key = safeProp(seg, 'key');
    const text = safeProp(seg, 'text');
    if (typeof key === 'string' && typeof text === 'string') {
      byKey.set(key, text);
      if (key.startsWith('decision:')) {
        const idxStr = key.slice('decision:'.length);
        if (/^\d+$/.test(idxStr)) {
          const idx = Number(idxStr);
          if (Number.isSafeInteger(idx) && idx > maxDecisionIdx) {
            maxDecisionIdx = idx;
          }
        }
      }
    }
  }
  const summary = sanitizeShareCopyText(byKey.get('summary') ?? '');
  const rawDecisionsProp = safeProp(original, 'decisions');
  let decisionCount = 0;
  if (Array.isArray(rawDecisionsProp) && maxDecisionIdx >= 0) {
    try {
      const len = rawDecisionsProp.length;
      if (typeof len === 'number' && Number.isFinite(len) && len > 0) {
        decisionCount = Math.min(Math.floor(len), maxDecisionIdx + 1);
      }
    } catch {
      decisionCount = 0;
    }
  }
  const decisions: string[] = [];
  for (let i = 0; i < decisionCount; i += 1) {
    const text = sanitizeInlineText(byKey.get(`decision:${i}`));
    if (text !== '') decisions.push(text);
  }
  const rawItems = safeRecordEntries<{ id?: unknown }>(safeProp(original, 'items'));
  const items: string[] = [];
  for (const item of rawItems) {
    const id = safeProp(item, 'id');
    if (typeof id !== 'string' || id === '') continue;
    const text = sanitizeInlineText(byKey.get(`item:${id}`));
    if (text !== '') items.push(text);
  }
  if (summary === '' && decisions.length === 0 && items.length === 0) return '';

  const blocks: string[] = [];
  const heading = sanitizeInlineText(safeProp(labels, 'heading'));
  if (heading !== '') blocks.push(heading);
  if (summary !== '') blocks.push(summary);
  if (decisions.length > 0) {
    const decLabel = sanitizeInlineText(safeProp(labels, 'decisions'));
    const lines = decisions.map((d) => `- ${d}`);
    blocks.push(decLabel !== '' ? [decLabel, ...lines].join('\n') : lines.join('\n'));
  }
  if (items.length > 0) {
    const itemLabel = sanitizeInlineText(safeProp(labels, 'items'));
    const lines = items.map((it) => `- ${it}`);
    blocks.push(itemLabel !== '' ? [itemLabel, ...lines].join('\n') : lines.join('\n'));
  }
  const note = sanitizeInlineText(safeProp(labels, 'note'));
  if (note !== '') blocks.push(note);
  return blocks.join('\n\n');
}

// ---------------------------------------------------------------------------
// 3. Follow-Up Email Reply Triage
// ---------------------------------------------------------------------------
function isRecipientReplied(recipient: unknown): boolean {
  const repliedAt = safeProp(recipient, 'repliedAt');
  return typeof repliedAt === 'string' && parseStrictIsoTimestamp(repliedAt) !== null;
}

/** Counts follow-up recipients by reply status (`all`, `replied`, `awaiting`). */
export function countFollowupRecipients(
  recipients: FollowupReplies['recipients'],
): Record<FollowupRecipientFilter, number> {
  const validRecipients = safeRecordEntries<FollowupReplies['recipients'][number]>(recipients);
  let replied = 0;
  let awaiting = 0;
  for (const r of validRecipients) {
    if (isRecipientReplied(r)) replied += 1;
    else awaiting += 1;
  }
  return { all: validRecipients.length, replied, awaiting };
}

/** Filters follow-up recipients by reply status. */
export function filterFollowupRecipients<R extends { repliedAt: string | null }>(
  recipients: readonly R[],
  filter: FollowupRecipientFilter,
): R[] {
  const validRecipients = safeRecordEntries<R>(recipients);
  if (filter === 'all') return validRecipients;
  if (filter === 'replied') return validRecipients.filter((r) => isRecipientReplied(r));
  if (filter === 'awaiting') return validRecipients.filter((r) => !isRecipientReplied(r));
  return [];
}

/** Counts Vy checked action items by verification status (`all`, `confirmed`, `disputed`, `no_word`). */
export function countFollowupVyItems(
  items: FollowupReplyCheckAnswer['items'],
): Record<FollowupVyItemFilter, number> {
  const validItems = safeRecordEntries<FollowupReplyCheckAnswer['items'][number]>(items);
  let confirmed = 0;
  let disputed = 0;
  let no_word = 0;
  for (const item of validItems) {
    const status = safeProp(item, 'status');
    if (status === 'confirmed') confirmed += 1;
    else if (status === 'disputed') disputed += 1;
    else if (status === 'no_word') no_word += 1;
  }
  return { all: validItems.length, confirmed, disputed, no_word };
}

/** Filters Vy checked action items by status. */
export function filterFollowupVyItems<I extends { status: 'confirmed' | 'disputed' | 'no_word' }>(
  items: readonly I[],
  filter: FollowupVyItemFilter,
): I[] {
  const validItems = safeRecordEntries<I>(items);
  if (filter === 'all') return validItems;
  if (filter !== 'confirmed' && filter !== 'disputed' && filter !== 'no_word') return [];
  return validItems.filter((item) => safeProp(item, 'status') === filter);
}

/** Formats a deterministic, AI-off awaiting-reply checklist with zero raw UUIDs or bidi/control chars. */
export function formatFollowupAwaitingCopy(
  recipients: FollowupReplies['recipients'],
  labels: { heading: string; status: string },
): string {
  const validRecipients = safeRecordEntries<FollowupReplies['recipients'][number]>(recipients);
  const status = sanitizeInlineText(safeProp(labels, 'status'));
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const r of validRecipients) {
    if (isRecipientReplied(r)) continue;
    const addr = sanitizeInlineText(safeProp(r, 'address'));
    if (addr === '') continue;
    const dedupeKey = addr.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    lines.push(status !== '' ? `- ${addr} (${status})` : `- ${addr}`);
  }
  if (lines.length === 0) return '';
  const heading = sanitizeInlineText(safeProp(labels, 'heading'));
  return heading !== '' ? [heading, ...lines].join('\n') : lines.join('\n');
}

/**
 * Formats a sanitized plain-text summary of Vy's follow-up reply check, clearly labeled as a draft
 * and stripped of raw UUIDs, control chars, and Unicode bidi overrides.
 */
export function formatFollowupVyStatusCopy(
  items: FollowupReplyCheckAnswer['items'],
  labels: {
    heading: string;
    draftLabel: string;
    statusLabels: Record<'confirmed' | 'disputed' | 'no_word', string>;
  },
): string {
  const validItems = safeRecordEntries<FollowupReplyCheckAnswer['items'][number]>(items);
  const statusLabels = safeProp(labels, 'statusLabels');
  const itemLines: string[] = [];
  for (const item of validItems) {
    const title = sanitizeInlineText(safeProp(item, 'title'));
    if (title === '') continue;
    const status = safeProp(item, 'status');
    const rawBadge = typeof status === 'string' ? safeOwnProp(statusLabels, status) : undefined;
    const badge = sanitizeInlineText(rawBadge);
    const head = badge !== '' ? `- [${badge}] ${title}` : `- ${title}`;
    const quote = sanitizeInlineText(safeProp(item, 'quote'));
    const addr = sanitizeInlineText(safeProp(item, 'address'));
    if (quote !== '' && addr !== '') {
      itemLines.push(`${head}\n  "${quote}" (${addr})`);
    } else if (quote !== '') {
      itemLines.push(`${head}\n  "${quote}"`);
    } else {
      itemLines.push(head);
    }
  }
  if (itemLines.length === 0) return '';
  const headerLines = [
    sanitizeInlineText(safeProp(labels, 'heading')),
    sanitizeInlineText(safeProp(labels, 'draftLabel')),
  ].filter((line) => line !== '');
  return headerLines.length > 0 ? `${headerLines.join('\n')}\n\n${itemLines.join('\n')}` : itemLines.join('\n');
}

// ---------------------------------------------------------------------------
// 4. Zalo Recap Composer
// ---------------------------------------------------------------------------
/** Computes live character budget metrics against `MEETING_ZALO_DRAFT_MAX` with safe integer bounds. */
export function computeZaloBudget(length: number, max: number = MEETING_ZALO_DRAFT_MAX): ZaloBudgetMeter {
  const safeMax =
    typeof max === 'number' && Number.isFinite(max) && max >= 1
      ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(max))
      : MEETING_ZALO_DRAFT_MAX;
  const safeLength =
    length === Number.POSITIVE_INFINITY
      ? safeMax + 1
      : typeof length === 'number' && Number.isFinite(length)
        ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(length)))
        : 0;
  const remaining = safeMax - safeLength;
  const percent = Math.min(100, Math.round((safeLength / safeMax) * 100));
  const tone: ZaloBudgetTone = safeLength > safeMax ? 'over' : safeLength >= Math.ceil(safeMax * 0.85) ? 'near' : 'ok';
  return { length: safeLength, max: safeMax, remaining, percent, tone };
}

/** Normalizes a Zalo decision or action-item selection key (strips unsafe/invisible chars, NFC-normalizes, trims). */
export function normalizeZaloKey(key: unknown): string {
  if (typeof key !== 'string') return '';
  return stripUnsafeChars(key, true).trim();
}

/** Sanitizes, NFC-normalizes, filters to non-empty strings, and deduplicates Zalo Select All keys. */
export function selectAllZaloKeys(keys: readonly string[]): string[] {
  const rawKeys = safeArray<unknown>(keys);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const rawKey of rawKeys) {
    const cleaned = normalizeZaloKey(rawKey);
    if (cleaned === '' || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

/** Sanitizes the composed Zalo recap draft for 1-click plain-text copy fallback (e.g. when the 48h OA window is closed). */
export function formatZaloCopyFallback(draftText: string): string {
  return sanitizeShareCopyText(draftText);
}
