// SPDX-License-Identifier: AGPL-3.0-only
// Pure Hermes-safe models for Mobile Pre-Meeting Brief sheet/pre-record card
// and Post-Meeting Quick Follow-up bar (issue #12446).
// Zero regex lookbehinds, zero ES2018 Unicode property escapes, zero contract imports.

import type { Locale } from '../approvals/format.ts';
import { isValidUuid, type OrgRole } from '../conversations/model.ts';
import type { CachedMeetingDetail, CachedMeetingsSnapshot } from './cache.ts';
import { isCombiningMarkCodePoint, sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import { preBriefText } from './i18n-pre-brief-followup.ts';
import {
  digestItemDueDate,
  formatActionItemDue,
  formatBriefMoneyDisplay,
  formatIsoDayForLocale,
  resolveMeetingBriefItemOwnerLabel,
  type MeetingActionItem,
  type MeetingBriefFacts,
  type MeetingResults,
} from './model.ts';

export const PRE_BRIEF_MAX_DECISIONS = 5;
export const PRE_BRIEF_MAX_OPEN_ACTIONS = 5;
export const PRE_BRIEF_MAX_DEALS = 5;
export const FOLLOWUP_MAX_DECISIONS = 5;
export const FOLLOWUP_MAX_OPEN_ACTIONS = 8;
const FOLLOWUP_SUMMARY_FALLBACK_MAX = 240;

const UUID_RE =
  /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const URL_RES: readonly RegExp[] = [
  /\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)[^\s<>]*/gi,
  /\b(?:[a-z0-9-]+\.)+(?:com|net|org|vn|io|me|us|app|dev|ai|co|so|ly|gl|link|info|test)(?::\d+)?[/?#][^\s<>]*/gi,
  /\/api\/[^\s<>]*/gi,
];
const PHONE_LIKE_RE = /\+?\d[\d\s().-]{7,}\d/;

const CACHE_MATCH_STOP_WORDS = new Set<string>([
  'cong', 'ty', 'tnhh', 'cp', 'co', 'phan', 'mtv', 'tm', 'dv', 'xnk', 'cty',
  'hop', 'cuoc', 'buoi', 'voi', 'cua', 'cho', 've', 'va', 'cac', 'tai', 'tu', 'den',
  'khach', 'hang', 'doi', 'tac', 'kh', 'nhom', 'phong', 'ban', 'du', 'an',
  'tuan', 'thang', 'quy', 'nam', 'ngay', 'sang', 'chieu', 'toi', 'dau', 'cuoi',
  'dinh', 'ky', 'danh', 'gia', 'trao', 'lam', 'viec', 'noi', 'bo', 'chot', 'bao',
  'trien', 'khai', 'ke', 'hoach', 'tong', 'ket', 'cap', 'nhat', 'nhanh',
  'meeting', 'call', 'sync', 'weekly', 'monthly', 'daily', 'quarterly', 'review',
  'check', 'checkin', 'followup', 'follow', 'up', 'update', 'planning', 'kickoff',
  'intro', 'demo', 'pitch', 'with', 'for', 'and', 'the', 'from', 'about', 'team',
  'client', 'customer', 'partner', 'project', 'company', 'corp', 'corporation',
  'ltd', 'limited', 'inc', 'llc', 'jsc', 'group',
]);

export interface PreMeetingBriefDealRow {
  title: string;
  stage: string;
  amountDisplay: string | null;
  expectedCloseDisplay: string | null;
}

export interface PreMeetingBriefActionRow {
  title: string;
  owner: string | null;
  dueDisplay: string | null;
  assigned: boolean;
}

export interface PreMeetingBriefViewModel {
  source: 'live' | 'offline-cache';
  customerName: string | null;
  inviteesCount: number;
  previousMeetingTitle: string | null;
  previousMeetingDateDisplay: string | null;
  deals: PreMeetingBriefDealRow[];
  moreDeals: boolean;
  decisions: string[];
  omittedDecisions: number;
  openActions: PreMeetingBriefActionRow[];
  omittedActions: number;
  empty: boolean;
}

export interface PreMeetingRecordCtaState {
  canRecord: boolean;
  disabled: boolean;
  reason: 'viewer' | 'recording-active' | 'offline' | 'pending-upload' | 'already-recorded' | null;
}

export type PostMeetingFollowupGate =
  | {
      status: 'ready';
      text: string;
      shareTitle: string;
      decisionsCount: number;
      openActionsCount: number;
      publishedTainted: boolean;
    }
  | { status: 'unpublished-draft' }
  | { status: 'empty' };

/** Returns true when agendaId is a valid trimmed UUID string. */
export function isValidBriefAgendaId(agendaId: string | null | undefined): agendaId is string {
  return typeof agendaId === 'string' && isValidUuid(agendaId.trim());
}

/** Strips raw 36-char UUID tokens from user-facing text without lookbehinds or Unicode escapes. */
export function stripRawUuids(raw: string): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  return raw
    .replace(UUID_RE, '')
    .replace(/\(\s*\)/g, '')
    .replace(/\[\s*\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Strips emails, URLs/media tickets, raw UUIDs, and long dashes for external share safety. */
export function scrubExternalShareLine(raw: unknown): string {
  const cleaned = sanitizeHermesDisplayLine(raw);
  if (cleaned.length === 0) return '';
  let out = cleaned;
  for (const pattern of URL_RES) {
    out = out.replace(pattern, '');
  }
  out = out
    .replace(EMAIL_RE, '')
    .replace(UUID_RE, '')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\(\s*\)/g, '')
    .replace(/\[\s*\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return out;
}

/** Sanitizes a single display line using Hermes-safe scrubbing + UUID & em-dash stripping. */
export function sanitizeBriefOrFollowupLine(raw: unknown): string {
  const cleaned = sanitizeHermesDisplayLine(raw);
  if (cleaned.length === 0) return '';
  return stripRawUuids(cleaned.replace(/[\u2013\u2014]/g, '-'));
}

/** Cleans an owner label for external sharing: drops emails, URLs, phone numbers, and raw UUIDs. */
function cleanOwnerForShare(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = sanitizeHermesDisplayLine(raw);
  if (trimmed.length === 0) return null;
  if (EMAIL_RE.test(trimmed)) {
    EMAIL_RE.lastIndex = 0;
    return null;
  }
  EMAIL_RE.lastIndex = 0;
  if (PHONE_LIKE_RE.test(trimmed)) return null;
  for (const pattern of URL_RES) {
    pattern.lastIndex = 0;
    if (pattern.test(trimmed)) {
      pattern.lastIndex = 0;
      return null;
    }
    pattern.lastIndex = 0;
  }
  const scrubbed = scrubExternalShareLine(trimmed);
  return scrubbed.length > 0 ? scrubbed : null;
}

function normalizePositiveCount(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 0;
  return Math.floor(raw);
}

/** Hermes-safe diacritic-insensitive ASCII folding for matching cached meeting titles offline. */
export function foldTextForCacheMatch(raw: string): string {
  const cleaned = sanitizeHermesDisplayLine(raw);
  if (cleaned.length === 0) return '';
  const decomposed = cleaned.normalize('NFD');
  let out = '';
  for (let i = 0; i < decomposed.length; i += 1) {
    const code = decomposed.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < decomposed.length) {
        const next = decomposed.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          if (!isCombiningMarkCodePoint(cp)) {
            out += decomposed.slice(i, i + 2);
          }
          i += 1;
        }
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    if (isCombiningMarkCodePoint(code)) continue;
    if (code === 0x0111 || code === 0x0110) {
      out += 'd';
    } else {
      out += decomposed.charAt(i);
    }
  }
  return out.toLowerCase().replace(/\s+/g, ' ').trim();
}

function extractAllWordTokensSet(raw: string | null | undefined): Set<string> {
  const words = new Set<string>();
  if (!raw) return words;
  const folded = foldTextForCacheMatch(raw);
  if (folded.length === 0) return words;
  for (const part of folded.split(/[^a-z0-9]+/)) {
    const token = part.trim();
    if (token.length >= 2) words.add(token);
  }
  return words;
}

function extractDistinctiveMatchTokens(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const folded = foldTextForCacheMatch(raw);
  if (folded.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of folded.split(/[^a-z0-9]+/)) {
    const token = part.trim();
    if (token.length < 2 || CACHE_MATCH_STOP_WORDS.has(token) || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

function sliceCodePointsSafe(text: string, maxCodePoints: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxCodePoints) return text;
  if (maxCodePoints <= 3) return chars.slice(0, maxCodePoints).join('');
  return `${chars.slice(0, maxCodePoints - 3).join('').trim()}...`;
}

/** Builds a clean view model from live `meetings.brief.facts` RPC output (zero AI required). */
export function buildPreMeetingBriefFromFacts(input: {
  facts: MeetingBriefFacts | null | undefined;
  locale: Locale;
  inviteesCount?: number;
  fallbackCustomerName?: string | null;
}): PreMeetingBriefViewModel {
  const localeKey: 'vi' | 'en' = input.locale === 'en' ? 'en' : 'vi';
  const inviteesCount = normalizePositiveCount(input.inviteesCount);
  const fallbackCustomer = sanitizeBriefOrFollowupLine(input.fallbackCustomerName ?? '') || null;

  if (!input.facts) {
    return {
      source: 'live',
      customerName: fallbackCustomer,
      inviteesCount,
      previousMeetingTitle: null,
      previousMeetingDateDisplay: null,
      deals: [],
      moreDeals: false,
      decisions: [],
      omittedDecisions: 0,
      openActions: [],
      omittedActions: 0,
      empty: fallbackCustomer === null && inviteesCount === 0,
    };
  }

  const facts = input.facts;
  const customerName =
    sanitizeBriefOrFollowupLine(facts.customer?.name ?? '') || fallbackCustomer;

  const previousMeetingTitle = facts.previous
    ? sanitizeBriefOrFollowupLine(facts.previous.title) || null
    : null;
  const previousMeetingDateDisplay = facts.previous
    ? sanitizeBriefOrFollowupLine(
        formatIsoDayForLocale(facts.previous.startedAt, localeKey),
      ) || null
    : null;

  const deals: PreMeetingBriefDealRow[] = [];
  for (const deal of facts.deals) {
    if (deals.length >= PRE_BRIEF_MAX_DEALS) break;
    const title = sanitizeBriefOrFollowupLine(deal.title);
    if (title.length === 0) continue;
    const stage = sanitizeBriefOrFollowupLine(deal.stage);
    const amountDisplay =
      deal.amount !== null
        ? sanitizeBriefOrFollowupLine(formatBriefMoneyDisplay(deal.amount, 'VND')) || null
        : null;
    const expectedCloseDisplay =
      deal.expectedClose !== null
        ? sanitizeBriefOrFollowupLine(formatIsoDayForLocale(deal.expectedClose, localeKey)) || null
        : null;
    deals.push({ title, stage, amountDisplay, expectedCloseDisplay });
  }
  const moreDeals =
    Boolean(facts.omitted?.moreDeals) || facts.deals.length > PRE_BRIEF_MAX_DEALS;

  const allCleanDecisions = facts.decisions
    .map((d) => sanitizeBriefOrFollowupLine(d))
    .filter((d) => d.length > 0);
  const decisions = allCleanDecisions.slice(0, PRE_BRIEF_MAX_DECISIONS);
  const extraTruncatedDecisions = Math.max(0, allCleanDecisions.length - decisions.length);
  const omittedDecisions =
    normalizePositiveCount(facts.omitted?.decisions) + extraTruncatedDecisions;

  const allCleanActions: PreMeetingBriefActionRow[] = [];
  for (const item of facts.items) {
    const title = sanitizeBriefOrFollowupLine(item.title);
    if (title.length === 0) continue;
    const resolvedOwner = resolveMeetingBriefItemOwnerLabel(item);
    const owner = sanitizeBriefOrFollowupLine(resolvedOwner) || null;
    const rawDue = digestItemDueDate(item);
    const dueDisplay =
      rawDue !== null
        ? sanitizeBriefOrFollowupLine(formatIsoDayForLocale(rawDue, localeKey)) || null
        : null;
    allCleanActions.push({
      title,
      owner,
      dueDisplay,
      assigned: item.assigned === true,
    });
  }
  const openActions = allCleanActions.slice(0, PRE_BRIEF_MAX_OPEN_ACTIONS);
  const extraTruncatedActions = Math.max(0, allCleanActions.length - openActions.length);
  const omittedActions =
    normalizePositiveCount(facts.omitted?.items) + extraTruncatedActions;

  const hasContent =
    customerName !== null ||
    inviteesCount > 0 ||
    deals.length > 0 ||
    decisions.length > 0 ||
    openActions.length > 0;

  return {
    source: 'live',
    customerName,
    inviteesCount,
    previousMeetingTitle,
    previousMeetingDateDisplay,
    deals,
    moreDeals,
    decisions,
    omittedDecisions,
    openActions,
    omittedActions,
    empty: !hasContent,
  };
}

function isOpenPublishedActionItem(item: MeetingActionItem): boolean {
  if (item.stage !== 'published') return false;
  if (item.status === 'accepted' || item.status === 'dismissed') return false;
  return sanitizeBriefOrFollowupLine(item.title).length > 0;
}

function detailSortTimestamp(detail: CachedMeetingDetail): number {
  const raw = detail.meeting.startedAt ?? detail.meeting.createdAt;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : detail.cachedAt;
}

function detailMatchesTokens(
  detail: CachedMeetingDetail,
  tokens: readonly string[],
  requireMinLengthIfSingle: boolean,
): boolean {
  if (tokens.length === 0) return false;
  if (requireMinLengthIfSingle && tokens.length === 1 && (tokens[0]?.length ?? 0) < 4) {
    return false;
  }
  const haystackWords = extractAllWordTokensSet(
    `${detail.meeting.title} ${detail.meeting.place ?? ''}`,
  );
  if (haystackWords.size === 0) return false;
  return tokens.every((token) => haystackWords.has(token));
}

/**
 * Offline / party-selection fallback built strictly from cached published minutes in `meetingsCache`.
 * ADR-0047 invariant: NEVER reads `results.draft` or `stage === 'draft'` action items.
 * Privacy invariant: drops generic business/meeting stop words and requires whole-word matching of
 * every distinctive customer (or event-title) token so unrelated meetings are never mixed in.
 */
export function buildOfflinePreMeetingBriefFromCache(input: {
  snapshot: CachedMeetingsSnapshot | null | undefined;
  eventTitle?: string | null;
  customerName?: string | null;
  inviteesCount?: number;
  locale: Locale;
}): PreMeetingBriefViewModel {
  const localeKey: 'vi' | 'en' = input.locale === 'en' ? 'en' : 'vi';
  const cleanCustomer = sanitizeBriefOrFollowupLine(input.customerName ?? '') || null;
  const inviteesCount = normalizePositiveCount(input.inviteesCount);

  const emptyResult: PreMeetingBriefViewModel = {
    source: 'offline-cache',
    customerName: cleanCustomer,
    inviteesCount,
    previousMeetingTitle: null,
    previousMeetingDateDisplay: null,
    deals: [],
    moreDeals: false,
    decisions: [],
    omittedDecisions: 0,
    openActions: [],
    omittedActions: 0,
    empty: cleanCustomer === null && inviteesCount === 0,
  };

  if (!input.snapshot || !input.snapshot.details) {
    return emptyResult;
  }

  // When a customer name is explicitly specified, never fall back to eventTitle if no distinctive
  // customer tokens remain (prevents matching a different customer through shared title words).
  const usingCustomerTokens = cleanCustomer !== null;
  const searchTokens = usingCustomerTokens
    ? extractDistinctiveMatchTokens(cleanCustomer)
    : extractDistinctiveMatchTokens(input.eventTitle);
  if (searchTokens.length === 0) {
    return emptyResult;
  }

  const candidates = Object.values(input.snapshot.details)
    .filter((entry) => {
      if (!entry.results) return false;
      const hasPublishedDecisions = (entry.results.published?.decisions.length ?? 0) > 0;
      const hasPublishedOpenItems = entry.results.items.some(isOpenPublishedActionItem);
      return (
        (hasPublishedDecisions || hasPublishedOpenItems) &&
        detailMatchesTokens(entry, searchTokens, !usingCustomerTokens)
      );
    })
    .sort((a, b) => detailSortTimestamp(b) - detailSortTimestamp(a));

  const latest = candidates[0];
  if (!latest || !latest.results) {
    return emptyResult;
  }

  const allDecisions = (latest.results.published?.decisions ?? [])
    .map((d) => sanitizeBriefOrFollowupLine(d))
    .filter((d) => d.length > 0);
  const decisions = allDecisions.slice(0, PRE_BRIEF_MAX_DECISIONS);
  const omittedDecisions = Math.max(0, allDecisions.length - decisions.length);

  const allActions: PreMeetingBriefActionRow[] = [];
  for (const item of latest.results.items) {
    if (!isOpenPublishedActionItem(item)) continue;
    const title = sanitizeBriefOrFollowupLine(item.title);
    if (title.length === 0) continue;
    const owner = sanitizeBriefOrFollowupLine(item.who) || null;
    const dueDisplay =
      sanitizeBriefOrFollowupLine(formatActionItemDue(item, input.locale) ?? '') || null;
    allActions.push({
      title,
      owner,
      dueDisplay,
      assigned: false,
    });
  }
  const openActions = allActions.slice(0, PRE_BRIEF_MAX_OPEN_ACTIONS);
  const omittedActions = Math.max(0, allActions.length - openActions.length);

  const prevTitle = sanitizeBriefOrFollowupLine(latest.meeting.title) || null;
  const rawDate = latest.meeting.startedAt ?? latest.meeting.createdAt;
  const prevDate =
    sanitizeBriefOrFollowupLine(formatIsoDayForLocale(rawDate, localeKey)) || null;

  const hasContent =
    cleanCustomer !== null ||
    inviteesCount > 0 ||
    decisions.length > 0 ||
    openActions.length > 0;

  return {
    source: 'offline-cache',
    customerName: cleanCustomer,
    inviteesCount,
    previousMeetingTitle: prevTitle,
    previousMeetingDateDisplay: prevDate,
    deals: [],
    moreDeals: false,
    decisions,
    omittedDecisions,
    openActions,
    omittedActions,
    empty: !hasContent,
  };
}

/**
 * Determines whether the 1-tap "Ghi âm ngay" primary CTA is enabled.
 * Strictly disabled for viewer role, when another recording is active, when queued for upload,
 * or when already recorded.
 */
export function resolvePreMeetingRecordCtaState(input: {
  role: OrgRole;
  isRecordingActive: boolean;
  isReadOnly?: boolean;
  isPendingUpload?: boolean;
  recordedMeetingId?: string | null;
}): PreMeetingRecordCtaState {
  if (input.role === 'viewer') {
    return { canRecord: false, disabled: true, reason: 'viewer' };
  }
  if (input.isRecordingActive) {
    return { canRecord: false, disabled: true, reason: 'recording-active' };
  }
  if (input.isReadOnly) {
    return { canRecord: false, disabled: true, reason: 'offline' };
  }
  if (input.isPendingUpload) {
    return { canRecord: false, disabled: true, reason: 'pending-upload' };
  }
  if (typeof input.recordedMeetingId === 'string' && input.recordedMeetingId.trim().length > 0) {
    return { canRecord: false, disabled: true, reason: 'already-recorded' };
  }
  return { canRecord: true, disabled: false, reason: null };
}

/** Viewer role must never see or trigger the Jump to Pending Approvals CTA. */
export function canShowApprovalsJump(role: OrgRole): boolean {
  return role !== 'viewer';
}

/**
 * Builds a concise, scannable VI/EN Post-Meeting Quick Follow-up recap strictly from PUBLISHED
 * minutes (ADR-0047).
 * - Includes meeting title, date, up to 5 published decisions, and up to 8 open published action
 *   items (with owners and due dates).
 * - If ONLY an unpublished recorder draft exists, returns `{ status: 'unpublished-draft' }`
 *   and NEVER includes any draft summary, draft decisions, or draft action items.
 * - Strips BiDi/control chars, lone surrogates, raw UUIDs, emails, URLs, and em dashes.
 */
export function buildPostMeetingQuickFollowup(input: {
  title: string;
  heldAtLabel?: string | null;
  results: MeetingResults | null | undefined;
  locale: Locale;
}): PostMeetingFollowupGate {
  const { results, locale } = input;
  if (!results) {
    return { status: 'empty' };
  }

  const published = results.published;
  const publishedDecisionsAll = (published?.decisions ?? [])
    .map((d) => scrubExternalShareLine(d))
    .filter((d) => d.length > 0);
  const publishedOpenItemsAll = results.items.filter(
    (item) =>
      item.stage === 'published' &&
      item.status !== 'accepted' &&
      item.status !== 'dismissed' &&
      scrubExternalShareLine(item.title).length > 0,
  );
  const publishedSummary = published ? scrubExternalShareLine(published.summary) : '';

  const hasAnyPublishedContent =
    publishedDecisionsAll.length > 0 ||
    publishedOpenItemsAll.length > 0 ||
    publishedSummary.length > 0;

  const hasDraftOnly =
    !hasAnyPublishedContent &&
    published === null &&
    (results.draft !== null || results.items.some((item) => item.stage === 'draft'));

  if (hasDraftOnly) {
    return { status: 'unpublished-draft' };
  }

  if (!hasAnyPublishedContent) {
    return { status: 'empty' };
  }

  const cleanTitle =
    scrubExternalShareLine(input.title) || preBriefText(locale, 'preBriefUntitled');
  const cleanDate = scrubExternalShareLine(input.heldAtLabel ?? '');

  const decisions = publishedDecisionsAll.slice(0, FOLLOWUP_MAX_DECISIONS);
  const omittedDecisions = publishedDecisionsAll.length - decisions.length;

  const openItems = publishedOpenItemsAll.slice(0, FOLLOWUP_MAX_OPEN_ACTIONS);
  const omittedActions = publishedOpenItemsAll.length - openItems.length;

  const sections: string[] = [];
  const headerLines = [`${preBriefText(locale, 'followupRecapHeader')}: ${cleanTitle}`];
  if (cleanDate.length > 0) {
    headerLines.push(preBriefText(locale, 'followupRecapDate', { date: cleanDate }));
  }
  sections.push(headerLines.join('\n'));

  if (decisions.length > 0) {
    const lines = [
      `${preBriefText(locale, 'followupRecapDecisions')}:`,
      ...decisions.map((decision) => `- ${decision}`),
    ];
    if (omittedDecisions > 0) {
      lines.push(
        preBriefText(locale, 'followupRecapMoreDecisions', { count: String(omittedDecisions) }),
      );
    }
    sections.push(lines.join('\n'));
  }

  if (openItems.length > 0) {
    const lines = [
      `${preBriefText(locale, 'followupRecapActions')}:`,
      ...openItems.map((item) => {
        const title = scrubExternalShareLine(item.title);
        const meta: string[] = [];
        const owner = cleanOwnerForShare(item.who);
        if (owner) meta.push(owner);
        const dueRaw = formatActionItemDue(item, locale);
        const due = dueRaw ? scrubExternalShareLine(dueRaw) : '';
        if (due.length > 0) meta.push(due);
        return meta.length > 0 ? `- [ ] ${title} (${meta.join(', ')})` : `- [ ] ${title}`;
      }),
    ];
    if (omittedActions > 0) {
      lines.push(
        preBriefText(locale, 'followupRecapMoreActions', { count: String(omittedActions) }),
      );
    }
    sections.push(lines.join('\n'));
  }

  // When published minutes have neither decisions nor open action items, include a concise
  // scrubbed summary excerpt so the recap stays useful offline and with AI off.
  if (decisions.length === 0 && openItems.length === 0 && publishedSummary.length > 0) {
    const excerpt = sliceCodePointsSafe(publishedSummary, FOLLOWUP_SUMMARY_FALLBACK_MAX);
    sections.push(`${preBriefText(locale, 'followupRecapSummary')}:\n${excerpt}`);
  }

  return {
    status: 'ready',
    text: sections.join('\n\n'),
    shareTitle: cleanTitle,
    decisionsCount: decisions.length,
    openActionsCount: openItems.length,
    publishedTainted:
      published?.tainted === true || openItems.some((item) => item.tainted === true),
  };
}
