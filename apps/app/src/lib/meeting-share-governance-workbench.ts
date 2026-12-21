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

const RAW_UUID_PATTERN = /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/gi;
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
      code === 0x200b ||
      code === 0x200c ||
      code === 0x200d ||
      code === 0x2060 ||
      code === 0xfeff;
    if (!isControl && !isLoneSurrogate && !isBidi && !isInvisibleFormat) {
      out += ch;
    }
  }
  return out;
}

function sanitizeInlineText(value: string | null | undefined): string {
  if (typeof value !== 'string' || value === '') return '';
  const cleaned = stripUnsafeChars(value, false).replace(RAW_UUID_PATTERN, '');
  return scrubIds(cleaned);
}

/**
 * Strips ASCII/C1 control characters, lone surrogates, Unicode bidi/invisible format characters, and raw UUIDs
 * while normalizing Unicode line/paragraph separators and preserving intentional line breaks and leading indentation.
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
      const body = line
        .slice(indent.length)
        .replace(RAW_UUID_PATTERN, '')
        .replace(/ {2,}/g, ' ')
        .trimEnd();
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
  if ('state' in item && item.state !== 'live') return true;
  const expiresMs = parseStrictIsoTimestamp(item.expiresAt);
  return expiresMs === null || expiresMs <= nowMs;
}

function isLinkExpiringSoon(item: MinutesLinkLike, nowMs: number): boolean {
  if (isLinkEnded(item, nowMs)) return false;
  const expiresMs = parseStrictIsoTimestamp(item.expiresAt);
  return expiresMs !== null && expiresMs > nowMs && expiresMs - nowMs <= LINK_EXPIRING_SOON_MS;
}

function isValidLinkViews(views: number | null): views is number {
  return typeof views === 'number' && Number.isFinite(views) && views >= 0;
}

function hasFirstViewedAt(firstViewedAt: string | null): boolean {
  return typeof firstViewedAt === 'string' && firstViewedAt.trim() !== '';
}

function canReadLinkViews(item: MinutesLinkLike): boolean {
  if ('canOpenMeeting' in item && !item.canOpenMeeting) return false;
  return isValidLinkViews(item.views);
}

function isLinkViewed(item: MinutesLinkLike): boolean {
  if (!canReadLinkViews(item) || !isValidLinkViews(item.views)) return false;
  return item.views > 0 || hasFirstViewedAt(item.firstViewedAt);
}

function isLinkNeverViewed(item: MinutesLinkLike): boolean {
  if (!canReadLinkViews(item)) return false;
  return item.views === 0 && !hasFirstViewedAt(item.firstViewedAt);
}

/** Counts public minutes links by governance bucket while never fabricating view status for unreadable org links. */
export function countMinutesLinks(
  items: readonly MinutesLinkLike[],
  nowMs: number = Date.now(),
): Record<MinutesLinkFilter, number> {
  const safeNowMs = normalizeNowMs(nowMs);
  let live = 0;
  let viewed = 0;
  let never_viewed = 0;
  let expiring_soon = 0;
  let ended = 0;
  for (const item of items) {
    if (isLinkEnded(item, safeNowMs)) ended += 1;
    else live += 1;
    if (isLinkViewed(item)) viewed += 1;
    if (isLinkNeverViewed(item)) never_viewed += 1;
    if (isLinkExpiringSoon(item, safeNowMs)) expiring_soon += 1;
  }
  return { all: items.length, live, viewed, never_viewed, expiring_soon, ended };
}

/** Filters per-meeting or org-wide minutes links by status bucket. */
export function filterMinutesLinks<T extends MinutesLinkLike>(
  items: readonly T[],
  filter: MinutesLinkFilter,
  nowMs: number = Date.now(),
): T[] {
  const safeNowMs = normalizeNowMs(nowMs);
  if (filter === 'all') return [...items];
  if (filter === 'live') return items.filter((item) => !isLinkEnded(item, safeNowMs));
  if (filter === 'viewed') return items.filter((item) => isLinkViewed(item));
  if (filter === 'never_viewed') return items.filter((item) => isLinkNeverViewed(item));
  if (filter === 'expiring_soon') return items.filter((item) => isLinkExpiringSoon(item, safeNowMs));
  if (filter === 'ended') return items.filter((item) => isLinkEnded(item, safeNowMs));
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
  const words = foldSearchText(query)
    .split(' ')
    .filter((w) => w !== '');
  if (words.length === 0) return byStatus;
  return byStatus.filter((item) => {
    const safeTitle =
      item.canOpenMeeting && typeof item.meetingTitle === 'string' ? foldSearchText(item.meetingTitle) : '';
    const creator = typeof item.createdByName === 'string' ? foldSearchText(item.createdByName) : '';
    const hay = `${safeTitle} ${creator}`.trim();
    return hay !== '' && words.every((w) => hay.includes(w));
  });
}

function sanitizeSafeHttpUrl(url: string): string {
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
  const safeUrl = sanitizeSafeHttpUrl(args.url);
  if (safeUrl === '') return '';
  const lines = [
    sanitizeInlineText(args.labels.intro),
    safeUrl,
    sanitizeInlineText(args.labels.expiresLine),
  ].filter((line) => line !== '');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// 2. Bilingual Minutes Version Publisher & Reader
// ---------------------------------------------------------------------------
function readDraftText(draft: Readonly<Record<string, string>>, key: string): string {
  if (!draft || typeof draft !== 'object') return '';
  if (!Object.hasOwn(draft, key)) return '';
  const value = draft[key];
  return typeof value === 'string' ? value : '';
}

/** Summarizes segment completion and Vy review flags (`filled`, `missing`, `refused`, `flagged`, `needsReview`). */
export function summarizeVersionSegments(
  segments: readonly { key: string }[],
  draft: Readonly<Record<string, string>>,
  translated: readonly Pick<TranslationSegment, 'key' | 'state' | 'codes'>[] = [],
): VersionCompletionSummary {
  const byKey = new Map(translated.map((s) => [s.key, s]));
  let filled = 0;
  let missing = 0;
  let refused = 0;
  let flagged = 0;
  let needsReview = 0;
  for (const seg of segments) {
    if (readDraftText(draft, seg.key).trim() !== '') filled += 1;
    else missing += 1;
    const tr = byKey.get(seg.key);
    const isRefused = tr?.state === 'refused';
    const isFlagged = tr !== undefined && tr.state !== 'refused' && Array.isArray(tr.codes) && tr.codes.length > 0;
    if (isRefused) refused += 1;
    if (isFlagged) flagged += 1;
    if (isRefused || isFlagged) needsReview += 1;
  }
  return { total: segments.length, filled, missing, refused, flagged, needsReview };
}

/** Filters bilingual publisher segments by completion or Vy review state. */
export function filterVersionSegments<S extends { key: string }>(
  segments: readonly S[],
  filter: VersionSegmentFilter,
  draft: Readonly<Record<string, string>>,
  translated: readonly Pick<TranslationSegment, 'key' | 'state' | 'codes'>[] = [],
): S[] {
  if (filter === 'all') return [...segments];
  if (filter === 'missing') {
    return segments.filter((seg) => readDraftText(draft, seg.key).trim() === '');
  }
  if (filter === 'needs_review') {
    const byKey = new Map(translated.map((s) => [s.key, s]));
    return segments.filter((seg) => {
      const tr = byKey.get(seg.key);
      return tr?.state === 'refused' || (tr !== undefined && Array.isArray(tr.codes) && tr.codes.length > 0);
    });
  }
  return [];
}

/** Formats a published second-language minutes version as sanitized plain text for reader copy. */
export function formatPublishedMinutesVersionCopy(
  version: Pick<MinutesVersion, 'segments'>,
  original: { decisions: readonly string[]; items: readonly { id: string; title: string }[] },
  labels: { heading: string; decisions: string; items: string; note: string },
): string {
  const byKey = new Map(version.segments.map((s) => [s.key, s.text]));
  const summary = sanitizeShareCopyText(byKey.get('summary') ?? '');
  const decisions = original.decisions.flatMap((_, i) => {
    const text = sanitizeInlineText(byKey.get(`decision:${i}`));
    return text === '' ? [] : [text];
  });
  const items = original.items.flatMap((item) => {
    const text = sanitizeInlineText(byKey.get(`item:${item.id}`));
    return text === '' ? [] : [text];
  });
  if (summary === '' && decisions.length === 0 && items.length === 0) return '';

  const blocks: string[] = [];
  const heading = sanitizeInlineText(labels.heading);
  if (heading !== '') blocks.push(heading);
  if (summary !== '') blocks.push(summary);
  if (decisions.length > 0) {
    const decLabel = sanitizeInlineText(labels.decisions);
    const lines = decisions.map((d) => `- ${d}`);
    blocks.push(decLabel !== '' ? [decLabel, ...lines].join('\n') : lines.join('\n'));
  }
  if (items.length > 0) {
    const itemLabel = sanitizeInlineText(labels.items);
    const lines = items.map((it) => `- ${it}`);
    blocks.push(itemLabel !== '' ? [itemLabel, ...lines].join('\n') : lines.join('\n'));
  }
  const note = sanitizeInlineText(labels.note);
  if (note !== '') blocks.push(note);
  return blocks.join('\n\n');
}

// ---------------------------------------------------------------------------
// 3. Follow-Up Email Reply Triage
// ---------------------------------------------------------------------------
function isRecipientReplied(recipient: { repliedAt: string | null }): boolean {
  return typeof recipient.repliedAt === 'string' && recipient.repliedAt.trim() !== '';
}

/** Counts follow-up recipients by reply status (`all`, `replied`, `awaiting`). */
export function countFollowupRecipients(
  recipients: FollowupReplies['recipients'],
): Record<FollowupRecipientFilter, number> {
  let replied = 0;
  let awaiting = 0;
  for (const r of recipients) {
    if (isRecipientReplied(r)) replied += 1;
    else awaiting += 1;
  }
  return { all: recipients.length, replied, awaiting };
}

/** Filters follow-up recipients by reply status. */
export function filterFollowupRecipients<R extends { repliedAt: string | null }>(
  recipients: readonly R[],
  filter: FollowupRecipientFilter,
): R[] {
  if (filter === 'all') return [...recipients];
  if (filter === 'replied') return recipients.filter((r) => isRecipientReplied(r));
  if (filter === 'awaiting') return recipients.filter((r) => !isRecipientReplied(r));
  return [];
}

/** Counts Vy checked action items by verification status (`all`, `confirmed`, `disputed`, `no_word`). */
export function countFollowupVyItems(
  items: FollowupReplyCheckAnswer['items'],
): Record<FollowupVyItemFilter, number> {
  let confirmed = 0;
  let disputed = 0;
  let no_word = 0;
  for (const item of items) {
    if (item.status === 'confirmed') confirmed += 1;
    else if (item.status === 'disputed') disputed += 1;
    else if (item.status === 'no_word') no_word += 1;
  }
  return { all: items.length, confirmed, disputed, no_word };
}

/** Filters Vy checked action items by status. */
export function filterFollowupVyItems<I extends { status: 'confirmed' | 'disputed' | 'no_word' }>(
  items: readonly I[],
  filter: FollowupVyItemFilter,
): I[] {
  if (filter === 'all') return [...items];
  return items.filter((item) => item.status === filter);
}

/** Formats a deterministic, AI-off awaiting-reply checklist with zero raw UUIDs or bidi/control chars. */
export function formatFollowupAwaitingCopy(
  recipients: FollowupReplies['recipients'],
  labels: { heading: string; status: string },
): string {
  const status = sanitizeInlineText(labels.status);
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const r of recipients) {
    if (isRecipientReplied(r)) continue;
    const addr = sanitizeInlineText(r.address);
    if (addr === '') continue;
    const dedupeKey = addr.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    lines.push(status !== '' ? `- ${addr} (${status})` : `- ${addr}`);
  }
  if (lines.length === 0) return '';
  const heading = sanitizeInlineText(labels.heading);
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
  const itemLines: string[] = [];
  for (const item of items) {
    const title = sanitizeInlineText(item.title);
    if (title === '') continue;
    const rawBadge =
      labels.statusLabels && typeof labels.statusLabels === 'object' && Object.hasOwn(labels.statusLabels, item.status)
        ? labels.statusLabels[item.status]
        : '';
    const badge = sanitizeInlineText(rawBadge);
    const head = badge !== '' ? `- [${badge}] ${title}` : `- ${title}`;
    const quote = sanitizeInlineText(item.quote);
    const addr = sanitizeInlineText(item.address);
    if (quote !== '' && addr !== '') {
      itemLines.push(`${head}\n  "${quote}" (${addr})`);
    } else if (quote !== '') {
      itemLines.push(`${head}\n  "${quote}"`);
    } else {
      itemLines.push(head);
    }
  }
  if (itemLines.length === 0) return '';
  const headerLines = [sanitizeInlineText(labels.heading), sanitizeInlineText(labels.draftLabel)].filter(
    (line) => line !== '',
  );
  return headerLines.length > 0 ? `${headerLines.join('\n')}\n\n${itemLines.join('\n')}` : itemLines.join('\n');
}

// ---------------------------------------------------------------------------
// 4. Zalo Recap Composer
// ---------------------------------------------------------------------------
/** Computes live character budget metrics against `MEETING_ZALO_DRAFT_MAX` with finite integer bounds. */
export function computeZaloBudget(length: number, max: number = MEETING_ZALO_DRAFT_MAX): ZaloBudgetMeter {
  const safeMax =
    typeof max === 'number' && Number.isFinite(max) && max >= 1 ? Math.floor(max) : MEETING_ZALO_DRAFT_MAX;
  const safeLength =
    length === Number.POSITIVE_INFINITY
      ? safeMax + 1
      : typeof length === 'number' && Number.isFinite(length)
        ? Math.max(0, Math.floor(length))
        : 0;
  const remaining = safeMax - safeLength;
  const percent = Math.min(100, Math.round((safeLength / safeMax) * 100));
  const tone: ZaloBudgetTone = safeLength > safeMax ? 'over' : safeLength >= Math.ceil(safeMax * 0.85) ? 'near' : 'ok';
  return { length: safeLength, max: safeMax, remaining, percent, tone };
}

/** Deduplicates a list of decision strings or action item IDs for Select All toggles. */
export function selectAllZaloKeys(keys: readonly string[]): string[] {
  return [...new Set(keys)];
}

/** Sanitizes the composed Zalo recap draft for 1-click plain-text copy fallback (e.g. when the 48h OA window is closed). */
export function formatZaloCopyFallback(draftText: string): string {
  return sanitizeShareCopyText(draftText);
}
