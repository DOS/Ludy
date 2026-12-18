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
  const normalized = value.replace(/\r\n?/g, '\n');
  let out = '';
  for (const ch of normalized) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === '\n') {
      out += keepNewlines ? '\n' : ' ';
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
    if (!isControl && !isBidi) {
      out += ch;
    }
  }
  return out;
}

function sanitizeInlineText(value: string | null | undefined): string {
  if (!value) return '';
  const cleaned = stripUnsafeChars(value, false).replace(RAW_UUID_PATTERN, '');
  return scrubIds(cleaned);
}

/**
 * Strips ASCII/C1 control characters, Unicode bidi overrides, and raw UUIDs while preserving intentional line breaks
 * and leading indentation. Used for multi-line plain-text copies and per-segment Copy original draft fills.
 */
export function sanitizeShareCopyText(value: string): string {
  if (!value) return '';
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

function isLinkEnded(item: MinutesLinkLike, nowMs: number): boolean {
  if ('state' in item) return item.state !== 'live';
  const expiresMs = Date.parse(item.expiresAt);
  return Number.isFinite(expiresMs) && expiresMs <= nowMs;
}

function isLinkExpiringSoon(item: MinutesLinkLike, nowMs: number): boolean {
  if (isLinkEnded(item, nowMs)) return false;
  const expiresMs = Date.parse(item.expiresAt);
  return Number.isFinite(expiresMs) && expiresMs > nowMs && expiresMs - nowMs <= LINK_EXPIRING_SOON_MS;
}

function canReadLinkViews(item: MinutesLinkLike): boolean {
  if ('canOpenMeeting' in item && !item.canOpenMeeting) return false;
  return item.views !== null;
}

function isLinkViewed(item: MinutesLinkLike): boolean {
  if (!canReadLinkViews(item)) return false;
  return (item.views ?? 0) > 0 || item.firstViewedAt !== null;
}

function isLinkNeverViewed(item: MinutesLinkLike): boolean {
  if (!canReadLinkViews(item)) return false;
  return item.views === 0 && item.firstViewedAt === null;
}

/** Counts public minutes links by governance bucket while never fabricating view status for unreadable org links. */
export function countMinutesLinks(
  items: readonly MinutesLinkLike[],
  nowMs: number = Date.now(),
): Record<MinutesLinkFilter, number> {
  let live = 0;
  let viewed = 0;
  let never_viewed = 0;
  let expiring_soon = 0;
  let ended = 0;
  for (const item of items) {
    if (isLinkEnded(item, nowMs)) ended += 1;
    else live += 1;
    if (isLinkViewed(item)) viewed += 1;
    if (isLinkNeverViewed(item)) never_viewed += 1;
    if (isLinkExpiringSoon(item, nowMs)) expiring_soon += 1;
  }
  return { all: items.length, live, viewed, never_viewed, expiring_soon, ended };
}

/** Filters per-meeting or org-wide minutes links by status bucket. */
export function filterMinutesLinks<T extends MinutesLinkLike>(
  items: readonly T[],
  filter: MinutesLinkFilter,
  nowMs: number = Date.now(),
): T[] {
  if (filter === 'all') return [...items];
  if (filter === 'live') return items.filter((item) => !isLinkEnded(item, nowMs));
  if (filter === 'viewed') return items.filter((item) => isLinkViewed(item));
  if (filter === 'never_viewed') return items.filter((item) => isLinkNeverViewed(item));
  if (filter === 'expiring_soon') return items.filter((item) => isLinkExpiringSoon(item, nowMs));
  return items.filter((item) => isLinkEnded(item, nowMs));
}

/**
 * Filters org-wide live links by status bucket and diacritic-insensitive query across meeting title and creator name.
 * Strictly respects `canOpenMeeting`: hidden titles are never matched or exposed in search.
 */
export function filterOrgMinutesLinks<
  T extends Pick<OrgMinutesLinkItem, 'canOpenMeeting' | 'meetingTitle' | 'createdByName' | 'expiresAt' | 'views' | 'firstViewedAt'>,
>(items: readonly T[], filter: MinutesLinkFilter, query: string, nowMs: number = Date.now()): T[] {
  const byStatus = filterMinutesLinks(items, filter, nowMs);
  const words = foldSearchText(query)
    .split(' ')
    .filter((w) => w !== '');
  if (words.length === 0) return byStatus;
  return byStatus.filter((item) => {
    const safeTitle = item.canOpenMeeting && item.meetingTitle !== null ? foldSearchText(item.meetingTitle) : '';
    const creator = item.createdByName !== null ? foldSearchText(item.createdByName) : '';
    const hay = `${safeTitle} ${creator}`.trim();
    return hay !== '' && words.every((w) => hay.includes(w));
  });
}

/**
 * Formats a one-time share link + expiry invite message for pasting into chat/email.
 * Never persists the token; strips control/bidi characters from every line and raw UUIDs from prose lines.
 */
export function formatMinutesLinkInviteMessage(args: {
  url: string;
  labels: { intro: string; expiresLine: string };
}): string {
  const cleanUrl = stripUnsafeChars(args.url, false).trim();
  if (cleanUrl === '') return '';
  const lines = [
    sanitizeInlineText(args.labels.intro),
    cleanUrl,
    sanitizeInlineText(args.labels.expiresLine),
  ].filter((line) => line !== '');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// 2. Bilingual Minutes Version Publisher & Reader
// ---------------------------------------------------------------------------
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
    if ((draft[seg.key] ?? '').trim() !== '') filled += 1;
    else missing += 1;
    const tr = byKey.get(seg.key);
    const isRefused = tr?.state === 'refused';
    const isFlagged = tr !== undefined && tr.state !== 'refused' && tr.codes.length > 0;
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
    return segments.filter((seg) => (draft[seg.key] ?? '').trim() === '');
  }
  const byKey = new Map(translated.map((s) => [s.key, s]));
  return segments.filter((seg) => {
    const tr = byKey.get(seg.key);
    return tr?.state === 'refused' || (tr !== undefined && tr.state !== 'refused' && tr.codes.length > 0);
  });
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
/** Counts follow-up recipients by reply status (`all`, `replied`, `awaiting`). */
export function countFollowupRecipients(
  recipients: FollowupReplies['recipients'],
): Record<FollowupRecipientFilter, number> {
  let replied = 0;
  let awaiting = 0;
  for (const r of recipients) {
    if (r.repliedAt !== null) replied += 1;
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
  if (filter === 'replied') return recipients.filter((r) => r.repliedAt !== null);
  return recipients.filter((r) => r.repliedAt === null);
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
    else no_word += 1;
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
  const lines: string[] = [];
  for (const r of recipients) {
    if (r.repliedAt !== null) continue;
    const addr = sanitizeInlineText(r.address);
    if (addr === '') continue;
    const line = status !== '' ? `- ${addr} (${status})` : `- ${addr}`;
    if (!lines.includes(line)) lines.push(line);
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
    const badge = sanitizeInlineText(labels.statusLabels[item.status]);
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
/** Computes live character budget metrics against `MEETING_ZALO_DRAFT_MAX`. */
export function computeZaloBudget(length: number, max: number = MEETING_ZALO_DRAFT_MAX): ZaloBudgetMeter {
  const safeMax = Math.max(1, max);
  const safeLength = Math.max(0, length);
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
