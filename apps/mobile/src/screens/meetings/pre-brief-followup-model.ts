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

// Unambiguous legal-entity multi-word prefixes/suffixes (stripped ONLY as whole contiguous sequences).
const LEGAL_ENTITY_SEQUENCES: readonly (readonly string[])[] = [
  ['cong', 'ty', 'tnhh', 'mtv'],
  ['cong', 'ty', 'tnhh'],
  ['cong', 'ty', 'co', 'phan'],
  ['cong', 'ty', 'cp'],
  ['cong', 'ty'],
  ['co', 'phan'],
  ['tm', 'dv'],
];

// Unambiguous single-word legal entity abbreviations (never personal/company name syllables such as
// "phan", "co", "cong", "ty", "an", "nam", "ban", "long", "phat").
const LEGAL_ENTITY_SINGLE_WORDS = new Set<string>([
  'tnhh', 'mtv', 'cp', 'cty', 'tmdv', 'xnk',
  'company', 'corp', 'corporation', 'ltd', 'limited', 'inc', 'llc', 'jsc',
]);

// Generic meeting-title stop words used ONLY when no customerName is supplied.
const EVENT_TITLE_STOP_WORDS = new Set<string>([
  ...LEGAL_ENTITY_SINGLE_WORDS,
  'hop', 'cuoc', 'buoi', 'voi', 'cua', 'cho', 've', 'va', 'cac', 'tai', 'tu', 'den',
  'khach', 'hang', 'doi', 'tac', 'kh', 'tuan', 'thang', 'ngay', 'dinh', 'ky', 'danh', 'gia',
  'meeting', 'call', 'sync', 'weekly', 'monthly', 'daily', 'quarterly', 'review',
  'checkin', 'followup', 'follow', 'up', 'update', 'with', 'for', 'and', 'the', 'from', 'about',
]);

export const PRE_BRIEF_MAX_SIGN_LINES = 3;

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
  matchedMeetingId: string | null;
  customerName: string | null;
  inviteesCount: number;
  previousMeetingTitle: string | null;
  previousMeetingDateDisplay: string | null;
  deals: PreMeetingBriefDealRow[];
  moreDeals: boolean;
  receivableSummary: string | null;
  supplierSummary: string | null;
  signSummaryLines: string[];
  decisions: string[];
  omittedDecisions: number;
  openActions: PreMeetingBriefActionRow[];
  omittedActions: number;
  hasCachedMatch: boolean;
  empty: boolean;
}

export interface PreMeetingRecordCtaState {
  canRecord: boolean;
  disabled: boolean;
  reason:
    | 'viewer'
    | 'recording-active'
    | 'offline'
    | 'ended'
    | 'pending-upload'
    | 'already-recorded'
    | null;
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

function isDateOrYearRangeRun(run: string): boolean {
  const ymd = /^(\d{4})[-./](\d{1,2})[-./](\d{1,2})$/.exec(run);
  if (ymd) {
    const month = Number(ymd[2]);
    const day = Number(ymd[3]);
    return month >= 1 && month <= 12 && day >= 1 && day <= 31;
  }
  const dmy = /^(\d{1,2})[-./](\d{1,2})[-./](\d{4})$/.exec(run);
  if (dmy) {
    const day = Number(dmy[1]);
    const month = Number(dmy[2]);
    return month >= 1 && month <= 12 && day >= 1 && day <= 31;
  }
  const years = /^((?:19|20)\d{2}) ?- ?((?:19|20)\d{2})$/.exec(run);
  if (years) {
    const first = Number(years[1]);
    const second = Number(years[2]);
    return second > first && second - first <= 10;
  }
  return false;
}

function isCurrencyAmountRun(text: string, start: number, last: number): boolean {
  const run = text.slice(start, last + 1);
  if (run.startsWith('0') || (run.includes('.') && run.includes(' '))) return false;
  if (!/^(?:[1-9]\d*|[1-9]\d{0,2}(?:\.\d{3})+)$/.test(run)) return false;
  const before = text.slice(Math.max(0, start - 12), start).toLowerCase();
  if (before.includes('+') || /\b(?:tel|sđt|sdt|hotline|zalo|phone)\b/.test(before)) return false;
  const digits = run.replace(/\D/g, '');
  if (
    digits.startsWith('0') ||
    digits.startsWith('84') ||
    digits.startsWith('1900') ||
    digits.startsWith('1800')
  ) {
    return false;
  }
  const after = text.slice(last + 1, last + 12);
  const currencyMatch = /^ {0,2}(?:đồng|dong|vnđ|vnd|usd|eur|đ|₫|\$|€)/i.exec(after);
  let hasCurrency = false;
  if (currencyMatch) {
    const nextIndex = currencyMatch[0].length;
    if (nextIndex >= after.length) {
      hasCurrency = true;
    } else {
      hasCurrency = !/[a-zA-Z0-9\u00c0-\u024f\u1e00-\u1eff]/.test(after.charAt(nextIndex));
    }
  }
  if (digits.length > 12) return false;
  if (hasCurrency) return true;
  if (digits.length >= 9) return run.includes('.') && digits.endsWith('000000');
  if (digits.length >= 7) return run.includes('.') && digits.endsWith('000');
  return run.includes('.');
}

function hasExternalPhoneNumber(text: string): boolean {
  const normalized = sanitizeHermesDisplayLine(text)
    .normalize('NFKC')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/[()[\]]/g, ' ')
    // Strip valid HH:mm[:ss] times and YYYY-MM-DD / DD/MM/YYYY dates before phone scanning so
    // Vietnamese date-times ("14:00 24/12/2026") and date ranges ("05/12 - 10/12/2026") are never
    // mistaken for phone numbers.
    .replace(/\b(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?\b/g, ' ')
    .replace(/\b(?:19|20)\d{2}[-./](?:0?[1-9]|1[0-2])[-./](?:0?[1-9]|[12]\d|3[01])\b/g, ' ')
    .replace(/\b(?:0?[1-9]|[12]\d|3[01])[-./](?:0?[1-9]|1[0-2])[-./](?:19|20)\d{2}\b/g, ' ');
  let start = -1;
  let last = -1;
  let digits = 0;
  for (let i = 0; i <= normalized.length; i += 1) {
    const c = i < normalized.length ? (normalized[i] ?? '') : '';
    const isDigit = c >= '0' && c <= '9';
    if (isDigit) {
      if (start < 0) start = i;
      last = i;
      digits += 1;
    } else if (!(c === ' ' || c === '\t' || c === '\n' || c === '.' || c === '-')) {
      if (
        start >= 0 &&
        last - start + 1 >= 9 &&
        digits >= 7 &&
        !isDateOrYearRangeRun(normalized.slice(start, last + 1)) &&
        !isCurrencyAmountRun(normalized, start, last)
      ) {
        return true;
      }
      start = -1;
      last = -1;
      digits = 0;
    }
  }
  for (const match of normalized.matchAll(/\b(?:0\d{1,3}|84)(?:[ /,_.-]+\d{2,4}){2,4}\b/g)) {
    const run = match[0];
    if (isDateOrYearRangeRun(run)) continue;
    const digitCount = run.replace(/\D/g, '').length;
    if (digitCount >= 9 && digitCount <= 12) return true;
  }
  return false;
}

/**
 * Hermes-safe contact detector matching `looksLikeChatRecapContact` in `model.ts`:
 * returns true if text contains an email, URL/media path, or phone number (while preserving
 * dates such as `24/12/2026` and currency amounts such as `150.000.000 VND`).
 */
export function containsExternalContactDetail(raw: string): boolean {
  const cleaned = sanitizeHermesDisplayLine(raw);
  if (cleaned.length === 0) return false;
  EMAIL_RE.lastIndex = 0;
  if (EMAIL_RE.test(cleaned)) {
    EMAIL_RE.lastIndex = 0;
    return true;
  }
  EMAIL_RE.lastIndex = 0;
  for (const pattern of URL_RES) {
    pattern.lastIndex = 0;
    if (pattern.test(cleaned)) {
      pattern.lastIndex = 0;
      return true;
    }
    pattern.lastIndex = 0;
  }
  // Strip raw UUIDs before phone scanning so embedded 36-char UUIDs (which scrubExternalShareLine
  // already removes) are never misclassified as phone numbers.
  return hasExternalPhoneNumber(stripRawUuids(cleaned));
}

/** Cleans an owner label for external sharing: drops emails, URLs, phone numbers, and raw UUIDs. */
function cleanOwnerForShare(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = sanitizeHermesDisplayLine(raw);
  if (trimmed.length === 0) return null;
  if (containsExternalContactDetail(trimmed)) return null;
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

function extractOrderedWordTokens(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const folded = foldTextForCacheMatch(raw);
  if (folded.length === 0) return [];
  const out: string[] = [];
  for (const part of folded.split(/[^a-z0-9]+/)) {
    const token = part.trim();
    if (token.length >= 1) out.push(token);
  }
  return out;
}

function matchesSequenceAt(
  words: readonly string[],
  offset: number,
  seq: readonly string[],
): boolean {
  if (offset < 0 || offset + seq.length > words.length) return false;
  for (let i = 0; i < seq.length; i += 1) {
    if (words[offset + i] !== seq[i]) return false;
  }
  return true;
}

/**
 * Extracts the core folded customer-name phrase after trimming ONLY unambiguous legal-entity
 * multi-word prefixes/suffixes ("cong ty", "co phan", "tm dv") and legal-only abbreviations
 * ("tnhh", "cp", "mtv", "ltd", "inc", ...).
 * Never strips lone "phan" or "co", and preserves 1-char tokens ("A Phát", "Minh Long 1").
 */
function extractCustomerPhraseTokens(raw: string | null | undefined): string[] {
  const words = extractOrderedWordTokens(raw);
  if (words.length === 0) return [];
  let start = 0;
  let end = words.length;

  let trimmed = true;
  while (trimmed && start < end) {
    trimmed = false;
    for (const seq of LEGAL_ENTITY_SEQUENCES) {
      if (end - start >= seq.length && matchesSequenceAt(words, start, seq)) {
        start += seq.length;
        trimmed = true;
        break;
      }
    }
    if (!trimmed && start < end && LEGAL_ENTITY_SINGLE_WORDS.has(words[start]!)) {
      start += 1;
      trimmed = true;
    }
  }

  trimmed = true;
  while (trimmed && end > start) {
    trimmed = false;
    for (const seq of LEGAL_ENTITY_SEQUENCES) {
      if (end - start >= seq.length && matchesSequenceAt(words, end - seq.length, seq)) {
        end -= seq.length;
        trimmed = true;
        break;
      }
    }
    if (!trimmed && end > start && LEGAL_ENTITY_SINGLE_WORDS.has(words[end - 1]!)) {
      end -= 1;
      trimmed = true;
    }
  }

  return words.slice(start, end);
}

function extractEventTitleDistinctiveTokens(raw: string | null | undefined): string[] {
  const words = extractOrderedWordTokens(raw);
  const filtered: string[] = [];
  for (let i = 0; i < words.length; ) {
    let matchedSeqLen = 0;
    for (const seq of LEGAL_ENTITY_SEQUENCES) {
      if (matchesSequenceAt(words, i, seq)) {
        matchedSeqLen = seq.length;
        break;
      }
    }
    if (matchedSeqLen > 0) {
      i += matchedSeqLen;
      continue;
    }
    filtered.push(words[i]!);
    i += 1;
  }

  const seen = new Set<string>();
  const out: string[] = [];
  for (const token of filtered) {
    if (EVENT_TITLE_STOP_WORDS.has(token) || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

function containsContiguousPhrase(
  haystackWords: readonly string[],
  phrase: readonly string[],
): boolean {
  if (phrase.length === 0 || haystackWords.length < phrase.length) return false;
  const maxStart = haystackWords.length - phrase.length;
  for (let i = 0; i <= maxStart; i += 1) {
    let matched = true;
    for (let j = 0; j < phrase.length; j += 1) {
      if (haystackWords[i + j] !== phrase[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

function sliceCodePointsSafe(text: string, maxCodePoints: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxCodePoints) return text;
  if (maxCodePoints <= 3) return chars.slice(0, maxCodePoints).join('');
  return `${chars.slice(0, maxCodePoints - 3).join('').trim()}...`;
}

function formatMoneyTotalsSummary(
  totals: readonly { currency: string; amount: string }[],
): string {
  return totals
    .map((entry) => sanitizeBriefOrFollowupLine(formatBriefMoneyDisplay(entry.amount, entry.currency)))
    .filter((entry) => entry.length > 0)
    .join(', ');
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
      matchedMeetingId: null,
      customerName: fallbackCustomer,
      inviteesCount,
      previousMeetingTitle: null,
      previousMeetingDateDisplay: null,
      deals: [],
      moreDeals: false,
      receivableSummary: null,
      supplierSummary: null,
      signSummaryLines: [],
      decisions: [],
      omittedDecisions: 0,
      openActions: [],
      omittedActions: 0,
      hasCachedMatch: false,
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

  let receivableSummary: string | null = null;
  if (facts.receivable && (facts.receivable.openCount > 0 || facts.receivable.overdueCount > 0)) {
    const totals =
      formatMoneyTotalsSummary(facts.receivable.openTotals) ||
      formatMoneyTotalsSummary(facts.receivable.overdueTotals);
    receivableSummary = sanitizeBriefOrFollowupLine(
      preBriefText(input.locale, 'preBriefReceivableLine', {
        open: String(facts.receivable.openCount),
        overdue: String(facts.receivable.overdueCount),
        totals: totals || '0',
      }),
    ) || null;
  }

  let supplierSummary: string | null = null;
  if (facts.supplier && facts.supplier.payableCount > 0) {
    const totals = formatMoneyTotalsSummary(facts.supplier.payableTotals);
    supplierSummary = sanitizeBriefOrFollowupLine(
      preBriefText(input.locale, 'preBriefSupplierLine', {
        count: String(facts.supplier.payableCount),
        totals: totals || '0',
      }),
    ) || null;
  }

  const signSummaryLines: string[] = [];
  if (facts.sign) {
    for (const contract of facts.sign.contracts) {
      if (signSummaryLines.length >= PRE_BRIEF_MAX_SIGN_LINES) break;
      const title = sanitizeBriefOrFollowupLine(contract.title);
      if (title.length === 0) continue;
      signSummaryLines.push(
        sanitizeBriefOrFollowupLine(
          preBriefText(input.locale, 'preBriefSignContractLine', {
            title,
            signed: String(contract.signedCount),
            total: String(contract.signerCount),
          }),
        ),
      );
    }
    for (const obligation of facts.sign.obligations) {
      if (signSummaryLines.length >= PRE_BRIEF_MAX_SIGN_LINES) break;
      const title = sanitizeBriefOrFollowupLine(obligation.title);
      if (title.length === 0) continue;
      signSummaryLines.push(
        sanitizeBriefOrFollowupLine(
          preBriefText(input.locale, 'preBriefSignObligationLine', {
            title,
            pending: String(obligation.pendingCount),
            overdue: String(obligation.overdueCount),
          }),
        ),
      );
    }
  }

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

  const hasRecordFacts =
    previousMeetingTitle !== null ||
    deals.length > 0 ||
    receivableSummary !== null ||
    supplierSummary !== null ||
    signSummaryLines.length > 0 ||
    decisions.length > 0 ||
    openActions.length > 0;
  const hasContent = customerName !== null || inviteesCount > 0 || hasRecordFacts;

  return {
    source: 'live',
    matchedMeetingId: facts.previous?.meetingId ?? null,
    customerName,
    inviteesCount,
    previousMeetingTitle,
    previousMeetingDateDisplay,
    deals,
    moreDeals,
    receivableSummary,
    supplierSummary,
    signSummaryLines,
    decisions,
    omittedDecisions,
    openActions,
    omittedActions,
    hasCachedMatch: hasRecordFacts,
    empty: !hasContent,
  };
}

function isOpenPublishedActionItem(item: MeetingActionItem): boolean {
  if (item.stage !== 'published') return false;
  if (item.status === 'dismissed') return false;
  return sanitizeBriefOrFollowupLine(item.title).length > 0;
}

function detailSortTimestamp(detail: CachedMeetingDetail): number {
  const raw = detail.meeting.startedAt ?? detail.meeting.createdAt;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : detail.cachedAt;
}

function detailMatchesCustomerPhrase(
  detail: CachedMeetingDetail,
  phrase: readonly string[],
): boolean {
  if (phrase.length === 0) return false;
  // A single short token (< 4 chars, e.g. "An" or "ABC") is too ambiguous to match across meetings.
  if (phrase.length === 1 && (phrase[0]?.length ?? 0) < 4) {
    return false;
  }
  const titleWords = extractOrderedWordTokens(detail.meeting.title);
  if (containsContiguousPhrase(titleWords, phrase)) return true;
  const placeWords = extractOrderedWordTokens(detail.meeting.place);
  return containsContiguousPhrase(placeWords, phrase);
}

function detailMatchesEventTitleTokens(
  detail: CachedMeetingDetail,
  tokens: readonly string[],
): boolean {
  if (tokens.length === 0) return false;
  if (tokens.length === 1 && (tokens[0]?.length ?? 0) < 5) {
    return false;
  }
  const haystackSet = new Set<string>([
    ...extractOrderedWordTokens(detail.meeting.title),
    ...extractOrderedWordTokens(detail.meeting.place),
  ]);
  if (haystackSet.size === 0) return false;
  return tokens.every((token) => haystackSet.has(token));
}

/**
 * Builds a Pre-Meeting Brief view model directly from a single server-authorized or cached meeting's
 * PUBLISHED minutes and open action items (ADR-0047: never reads `results.draft` or `stage === 'draft'`).
 */
export function buildPreMeetingBriefFromPublishedDetail(input: {
  meeting: Pick<CachedMeetingDetail['meeting'], 'id' | 'title' | 'startedAt' | 'createdAt'>;
  results: MeetingResults | null | undefined;
  customerName?: string | null;
  inviteesCount?: number;
  locale: Locale;
  source: 'live' | 'offline-cache';
}): PreMeetingBriefViewModel {
  const localeKey: 'vi' | 'en' = input.locale === 'en' ? 'en' : 'vi';
  const cleanCustomer = sanitizeBriefOrFollowupLine(input.customerName ?? '') || null;
  const inviteesCount = normalizePositiveCount(input.inviteesCount);

  if (!input.results) {
    return {
      source: input.source,
      matchedMeetingId: null,
      customerName: cleanCustomer,
      inviteesCount,
      previousMeetingTitle: null,
      previousMeetingDateDisplay: null,
      deals: [],
      moreDeals: false,
      receivableSummary: null,
      supplierSummary: null,
      signSummaryLines: [],
      decisions: [],
      omittedDecisions: 0,
      openActions: [],
      omittedActions: 0,
      hasCachedMatch: false,
      empty: cleanCustomer === null && inviteesCount === 0,
    };
  }

  const allDecisions = (input.results.published?.decisions ?? [])
    .map((d) => sanitizeBriefOrFollowupLine(d))
    .filter((d) => d.length > 0);
  const decisions = allDecisions.slice(0, PRE_BRIEF_MAX_DECISIONS);
  const omittedDecisions = Math.max(0, allDecisions.length - decisions.length);

  const allActions: PreMeetingBriefActionRow[] = [];
  for (const item of input.results.items) {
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
      assigned: item.status === 'accepted',
    });
  }
  const openActions = allActions.slice(0, PRE_BRIEF_MAX_OPEN_ACTIONS);
  const omittedActions = Math.max(0, allActions.length - openActions.length);

  if (decisions.length === 0 && openActions.length === 0) {
    return {
      source: input.source,
      matchedMeetingId: null,
      customerName: cleanCustomer,
      inviteesCount,
      previousMeetingTitle: null,
      previousMeetingDateDisplay: null,
      deals: [],
      moreDeals: false,
      receivableSummary: null,
      supplierSummary: null,
      signSummaryLines: [],
      decisions: [],
      omittedDecisions: 0,
      openActions: [],
      omittedActions: 0,
      hasCachedMatch: false,
      empty: cleanCustomer === null && inviteesCount === 0,
    };
  }

  const prevTitle = sanitizeBriefOrFollowupLine(input.meeting.title) || null;
  const rawDate = input.meeting.startedAt ?? input.meeting.createdAt;
  const prevDate =
    sanitizeBriefOrFollowupLine(formatIsoDayForLocale(rawDate, localeKey)) || null;
  const hasCachedMatch =
    prevTitle !== null || decisions.length > 0 || openActions.length > 0;
  const hasContent = cleanCustomer !== null || inviteesCount > 0 || hasCachedMatch;

  return {
    source: input.source,
    matchedMeetingId: input.meeting.id,
    customerName: cleanCustomer,
    inviteesCount,
    previousMeetingTitle: prevTitle,
    previousMeetingDateDisplay: prevDate,
    deals: [],
    moreDeals: false,
    receivableSummary: null,
    supplierSummary: null,
    signSummaryLines: [],
    decisions,
    omittedDecisions,
    openActions,
    omittedActions,
    hasCachedMatch,
    empty: !hasContent,
  };
}

/**
 * Offline / party-selection fallback built strictly from cached published minutes in `meetingsCache`.
 * ADR-0047 invariant: NEVER reads `results.draft` or `stage === 'draft'` action items.
 * Privacy invariant:
 * - For customer names, strips ONLY outer legal-entity words and requires the remaining customer
 *   name to appear as a contiguous whole-word phrase (rejecting single tokens shorter than 4 chars).
 * - For event titles (when no customer name is given), requires all distinctive non-generic tokens
 *   to match whole words (and >= 5 chars if only one distinctive token remains).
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
    matchedMeetingId: null,
    customerName: cleanCustomer,
    inviteesCount,
    previousMeetingTitle: null,
    previousMeetingDateDisplay: null,
    deals: [],
    moreDeals: false,
    receivableSummary: null,
    supplierSummary: null,
    signSummaryLines: [],
    decisions: [],
    omittedDecisions: 0,
    openActions: [],
    omittedActions: 0,
    hasCachedMatch: false,
    empty: cleanCustomer === null && inviteesCount === 0,
  };

  if (!input.snapshot || !input.snapshot.details) {
    return emptyResult;
  }

  // When a customer name is explicitly specified, never fall back to eventTitle if no distinctive
  // customer phrase remains (prevents matching a different customer through shared title words).
  const usingCustomerPhrase = cleanCustomer !== null;
  const customerPhrase = usingCustomerPhrase ? extractCustomerPhraseTokens(cleanCustomer) : [];
  const titleTokens = usingCustomerPhrase ? [] : extractEventTitleDistinctiveTokens(input.eventTitle);
  if (usingCustomerPhrase && customerPhrase.length === 0) {
    return emptyResult;
  }
  if (!usingCustomerPhrase && titleTokens.length === 0) {
    return emptyResult;
  }

  const candidates = Object.values(input.snapshot.details)
    .filter((entry) => {
      if (!entry.results) return false;
      const hasPublishedDecisions = (entry.results.published?.decisions.length ?? 0) > 0;
      const hasPublishedOpenItems = entry.results.items.some(isOpenPublishedActionItem);
      if (!hasPublishedDecisions && !hasPublishedOpenItems) return false;
      return usingCustomerPhrase
        ? detailMatchesCustomerPhrase(entry, customerPhrase)
        : detailMatchesEventTitleTokens(entry, titleTokens);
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
      assigned: item.status === 'accepted',
    });
  }
  const openActions = allActions.slice(0, PRE_BRIEF_MAX_OPEN_ACTIONS);
  const omittedActions = Math.max(0, allActions.length - openActions.length);

  const prevTitle = sanitizeBriefOrFollowupLine(latest.meeting.title) || null;
  const rawDate = latest.meeting.startedAt ?? latest.meeting.createdAt;
  const prevDate =
    sanitizeBriefOrFollowupLine(formatIsoDayForLocale(rawDate, localeKey)) || null;

  const hasCachedMatch =
    prevTitle !== null || decisions.length > 0 || openActions.length > 0;
  const hasContent = cleanCustomer !== null || inviteesCount > 0 || hasCachedMatch;

  return {
    source: 'offline-cache',
    matchedMeetingId: latest.meetingId,
    customerName: cleanCustomer,
    inviteesCount,
    previousMeetingTitle: prevTitle,
    previousMeetingDateDisplay: prevDate,
    deals: [],
    moreDeals: false,
    receivableSummary: null,
    supplierSummary: null,
    signSummaryLines: [],
    decisions,
    omittedDecisions,
    openActions,
    omittedActions,
    hasCachedMatch,
    empty: !hasContent,
  };
}

/**
 * Determines whether the 1-tap "Ghi âm ngay" primary CTA is enabled.
 * Strictly disabled for viewer role, when another recording is active, offline read-only,
 * when the event has ended, when queued for upload, or when already recorded.
 */
export function resolvePreMeetingRecordCtaState(input: {
  role: OrgRole;
  isRecordingActive: boolean;
  isReadOnly?: boolean;
  endsAt?: string | null;
  nowMs?: number;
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
  if (typeof input.endsAt === 'string' && input.endsAt.trim().length > 0) {
    const endMs = Date.parse(input.endsAt);
    const now = typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
    if (!Number.isNaN(endMs) && endMs <= now) {
      return { canRecord: false, disabled: true, reason: 'ended' };
    }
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
    .filter((d) => typeof d === 'string' && !containsExternalContactDetail(d))
    .map((d) => scrubExternalShareLine(d))
    .filter((d) => d.length > 0 && !containsExternalContactDetail(d));
  const publishedOpenItemsAll = results.items.filter((item) => {
    if (item.stage !== 'published') return false;
    if (item.status === 'dismissed') return false;
    if (Array.isArray(item.flags) && item.flags.includes('contact_in_title')) return false;
    if (containsExternalContactDetail(item.title)) return false;
    const cleaned = scrubExternalShareLine(item.title);
    return cleaned.length > 0 && !containsExternalContactDetail(cleaned);
  });
  const rawSummary = published?.summary ?? '';
  const publishedSummary =
    published && !containsExternalContactDetail(rawSummary)
      ? scrubExternalShareLine(rawSummary)
      : '';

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

  const rawTitleClean = containsExternalContactDetail(input.title)
    ? ''
    : scrubExternalShareLine(input.title);
  const cleanTitle = rawTitleClean || preBriefText(locale, 'preBriefUntitled');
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
        const due =
          dueRaw && !containsExternalContactDetail(dueRaw)
            ? scrubExternalShareLine(dueRaw)
            : '';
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
