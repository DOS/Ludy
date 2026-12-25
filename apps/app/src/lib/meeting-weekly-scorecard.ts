// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic engine for Initiative 4L-2 (#13008):
// 1. Vietnam UTC+7 Mon-Sun Week-over-Week (WoW) Executive Digest rollup from already-fetched
//    meetings, published decisions, open action items, keyword trackers, and optional owner/admin load.
// 2. Customer / Deal / Project weekly highlights rollup using human display names only (zero raw UUIDs).
// 3. Linear-time PII / UUID / token / media-URL / BiDi scrubber and 3-format scrubbed executive exports
//    (Zalo/Email plain text, Markdown .md, and CSP-safe XSS-escaped A4 PDF print HTML with zero scripts).
// 4. Interactive Sales/CS Call Scorecard Rubric engine (Sales B2B BANT-VN / CSKH & Renewal / General)
//    with transparent 0-100 scoring, grade bands, clickable [mm:ss] citations, and manual overrides.
// 100% functional with AI off, ADR-0047 published-only visibility for non-recorders, zero React/RPC imports.
import type {
  ActionItemView,
  DecisionRegister,
  HighlightReelItem,
  LoadWeek,
  MeetingLink,
  MeetingListItem,
  MeetingResults,
  OpenActionItemsResponse,
  TrackerWeek,
  TranscriptSegment,
} from '@ludy/kernel-contract';
import {
  formatScorecardClock,
  normalizeScorecardText,
  type MeetingCoachingScorecardModel,
} from './meeting-coaching-scorecard.ts';
import { scrubIds } from './meeting-series-workbench.ts';
import { toVietnamDay } from './meeting-team-insights.ts';

export type WeeklyScorecardLocale = 'vi' | 'en';
export type WeeklyEntityKind = 'deal' | 'party' | 'project';

export const CALL_RUBRIC_MODES = ['sales_bant_vn', 'cs_renewal', 'general'] as const;
export type CallRubricMode = (typeof CALL_RUBRIC_MODES)[number];

export const RUBRIC_DIMENSION_IDS = [
  'discovery_csat',
  'pricing_scope',
  'objections_risk',
  'talk_questions',
  'decisions_next_steps',
] as const;
export type RubricDimensionId = (typeof RUBRIC_DIMENSION_IDS)[number];

export type RubricDimensionStatus = 'passed' | 'partial' | 'needs_work';
export type RubricManualOverride = 'passed' | 'needs_work';
export type RubricOverridesMap = Partial<Record<RubricDimensionId, RubricManualOverride>>;
export type CallScorecardGrade = 'good' | 'fair' | 'needs_improvement';

export const RUBRIC_DIMENSION_WEIGHT = 20;
export const RUBRIC_PARTIAL_SCORE = 12;
export const RUBRIC_GOOD_THRESHOLD = 80;
export const RUBRIC_FAIR_THRESHOLD = 60;
export const COACHING_NOTE_MAX_CHARS = 1200;

const VN_OFFSET_MS = 7 * 60 * 60 * 1000;
const BLOB_REVOKE_DELAY_MS = 60_000;
const ENTITY_ROLLUP_UI_MAX = 12;
const ENTITY_ROLLUP_EXPORT_MAX = 10;
const HIGHLIGHTS_EXPORT_MAX = 12;

// Linear-time (ReDoS-free) scrub patterns: no nested quantifiers or catastrophic backtracking.
const LINE_BREAK_RE = /[\t\n\r\v\f\u0085\u2028\u2029]/g;
const UNSAFE_UNICODE_RE = /[\p{Cc}\p{Cf}\p{Cs}\u{E0000}-\u{E007F}]/gu;
const DASH_RE = /[\u2013\u2014]/g;
const WHITESPACE_RE = /[ \t]+/g;
const UUID_EXACT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RAW_UUID_RE = /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}(?![A-Za-z0-9_-])/g;
const BEARER_TOKEN_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{10,}(?![A-Za-z0-9._~+/=-])/gi;
const API_KEY_TOKEN_RE = /\b(?:sk|pk|tok|key|secret|pat|ghp|gho|ghu|xoxb|xoxp|xoxa|xoxr|eyJ)[-_][A-Za-z0-9._-]{10,}(?![A-Za-z0-9._-])/g;
const URL_RE = /\b(?:https?:\/\/|wss?:\/\/)[^\s<>"')\]}]+/gi;
const MEDIA_PATH_RE = /\/api\/[^\s<>"')\]}]+/gi;
const QUERY_SECRET_RE = /[?&](?:ticket|token|sig|signature|access_token|auth|key)=[^&\s<>"')\]}]+/gi;
const EMAIL_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9][A-Za-z0-9._%+-]{0,63}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?![A-Za-z0-9-])/g;
// Matches candidate phone tokens with digits and simple separators (including after ":" like "SĐT:0912345678"); exact digit-length check runs in callback.
const PHONE_CANDIDATE_RE = /(?<![0-9A-Za-z/.-])(?:\(\+84\)|\+84|0084|\+[1-9][0-9]{0,2}|0)[0-9 .-]{8,16}[0-9](?![0-9A-Za-z-])/g;
const EMPTY_PARENS_RE = /\(\s*\)/g;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const EN_LOCALE_RE = /^en(?:-|$)/i;

export function resolveWeeklyLocale(rawLocale: string | null | undefined): WeeklyScorecardLocale {
  return typeof rawLocale === 'string' && EN_LOCALE_RE.test(rawLocale.trim()) ? 'en' : 'vi';
}

function normalizeUuid(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return UUID_EXACT_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

function safeNonNegativeInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value));
}

function looksLikeDateOrRatio(candidate: string): boolean {
  if (DAY_RE.test(candidate.trim())) return true;
  if (/^\d{4}-\d{2}-\d{2}/.test(candidate.trim())) return true;
  return false;
}

function isPhoneCandidate(candidate: string): boolean {
  if (looksLikeDateOrRatio(candidate)) return false;
  const trimmed = candidate.trim();
  const digits = trimmed.replace(/\D/g, '');
  if (trimmed.startsWith('0')) {
    return digits.length === 10 || digits.length === 11;
  }
  if (trimmed.startsWith('(+84)') || trimmed.startsWith('+84') || trimmed.startsWith('0084')) {
    return digits.length >= 11 && digits.length <= 13;
  }
  if (trimmed.startsWith('+')) {
    return digits.length >= 9 && digits.length <= 15;
  }
  return false;
}

/**
 * Linear-time scrubber for single-line executive/coaching strings:
 * removes BiDi/control characters, replaces em/en dashes, strips JWTs, tokens, URLs, media paths,
 * query tickets, emails, phone numbers, and raw UUIDs / prefixed IDs.
 */
export function scrubExecutiveText(
  raw: unknown,
  locale: WeeklyScorecardLocale = 'vi',
): string {
  if (typeof raw !== 'string' || raw === '') return '';
  const redactedToken = locale === 'en' ? '[redacted]' : '[đã ẩn]';
  const redactedEmail = locale === 'en' ? '[redacted-email]' : '[email đã ẩn]';
  const redactedPhone = locale === 'en' ? '[redacted-phone]' : '[số điện thoại đã ẩn]';
  const redactedLink = locale === 'en' ? '[redacted-link]' : '[liên kết đã ẩn]';

  let text = raw
    .replace(LINE_BREAK_RE, ' ')
    .replace(UNSAFE_UNICODE_RE, '')
    .normalize('NFC')
    .replace(DASH_RE, '-');

  text = text
    .replace(JWT_RE, redactedToken)
    .replace(BEARER_TOKEN_RE, redactedToken)
    .replace(API_KEY_TOKEN_RE, redactedToken)
    .replace(URL_RE, redactedLink)
    .replace(MEDIA_PATH_RE, redactedLink)
    .replace(QUERY_SECRET_RE, '')
    .replace(EMAIL_RE, redactedEmail)
    .replace(PHONE_CANDIDATE_RE, (match) => (isPhoneCandidate(match) ? redactedPhone : match))
    .replace(RAW_UUID_RE, '');

  text = scrubIds(text)
    .replace(EMPTY_PARENS_RE, '')
    .replace(WHITESPACE_RE, ' ')
    .trim();

  return text;
}

/** Multi-line linear-time scrubber preserving paragraph breaks and 2-space nested bullet indentation. */
export function scrubExecutiveMultiline(
  raw: unknown,
  locale: WeeklyScorecardLocale = 'vi',
): string {
  if (typeof raw !== 'string' || raw === '') return '';
  const normalized = raw.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n').map((line) => {
    const trimmed = line.trim();
    if (trimmed === '') return '';
    const leadingIndent = line.startsWith('  ') ? '  ' : '';
    return `${leadingIndent}${scrubExecutiveText(trimmed, locale)}`;
  });
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function shiftCalendarDay(day: string, deltaDays: number): string {
  const parts = day.split('-').map(Number);
  const year = parts[0] ?? 1970;
  const month = parts[1] ?? 1;
  const date = parts[2] ?? 1;
  return new Date(Date.UTC(year, month - 1, date + deltaDays)).toISOString().slice(0, 10);
}

export interface VietnamWeekBounds {
  readonly todayDay: string;
  readonly thisWeekStart: string;
  readonly thisWeekEnd: string;
  readonly lastWeekStart: string;
  readonly lastWeekEnd: string;
}

/**
 * Computes Vietnam UTC+7 (Asia/Ho_Chi_Minh) Monday-Sunday week bounds for This Week and Last Week.
 */
export function getVietnamWeekBounds(nowMs: number = Date.now()): VietnamWeekBounds {
  const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  const vnDate = new Date(safeNow + VN_OFFSET_MS);
  const todayDay = vnDate.toISOString().slice(0, 10);
  // getUTCDay(): Sun=0, Mon=1, ..., Sat=6 -> offset from Monday: Mon=0, ..., Sun=6.
  const mondayOffset = (vnDate.getUTCDay() + 6) % 7;
  const thisWeekStart = shiftCalendarDay(todayDay, -mondayOffset);
  const thisWeekEnd = shiftCalendarDay(thisWeekStart, 6);
  const lastWeekStart = shiftCalendarDay(thisWeekStart, -7);
  const lastWeekEnd = shiftCalendarDay(thisWeekStart, -1);
  return {
    todayDay,
    thisWeekStart,
    thisWeekEnd,
    lastWeekStart,
    lastWeekEnd,
  };
}

function isDayInRange(day: string | null, startDay: string, endDay: string): boolean {
  if (day === null || !DAY_RE.test(day)) return false;
  return day >= startDay && day <= endDay;
}

function meetingHeldDay(meeting: Pick<MeetingListItem, 'startedAt' | 'createdAt'>): string | null {
  if (typeof meeting.startedAt === 'string' && meeting.startedAt.trim() !== '') {
    const day = toVietnamDay(meeting.startedAt);
    if (day !== null) return day;
  }
  return toVietnamDay(meeting.createdAt);
}

function pctOf(part: number, total: number): number {
  if (total <= 0 || part <= 0) return 0;
  return Math.min(100, Math.round((part / total) * 100));
}

export interface WowMetricDelta {
  readonly thisWeek: number;
  readonly lastWeek: number;
  readonly delta: number;
  readonly deltaPct: number | null;
}

export interface WowPercentageDelta {
  readonly thisWeekPct: number;
  readonly lastWeekPct: number;
  readonly deltaPoints: number;
  readonly thisWeekCount: number;
  readonly thisWeekTotal: number;
  readonly lastWeekCount: number;
  readonly lastWeekTotal: number;
}

export interface WeeklyActionDigestMetrics {
  readonly available: boolean;
  readonly openCount: number;
  readonly overdueCount: number;
  readonly dueThisWeekCount: number;
  readonly unassignedCount: number;
  readonly thisWeekMeetingsActions: number;
  readonly lastWeekMeetingsActions: number;
}

export interface WeeklyEntityHighlight {
  readonly key: string;
  readonly kind: WeeklyEntityKind;
  readonly id: string;
  readonly displayName: string;
  readonly meetingsCount: number;
  readonly decisionsCount: number;
  readonly openActionsCount: number;
  readonly overdueActionsCount: number;
  readonly latestMeetingId: string | null;
  readonly latestMeetingTitle: string | null;
  readonly latestDecisionText: string | null;
}

export interface WeeklyHighlightClip {
  readonly highlightId: string;
  readonly meetingId: string;
  readonly meetingTitle: string;
  readonly meetingDay: string;
  readonly startSeconds: number;
  readonly endSeconds: number;
  readonly timestampLabel: string;
  readonly speakerLabel: string;
  readonly quote: string;
  readonly markedBy: string | null;
}

export interface WeeklyDigestTrackerItem {
  readonly term: string;
  readonly count: number;
}

export interface WeeklyDigestLoadSummary {
  readonly weekStart: string;
  readonly weekEnd: string;
  readonly meetings: number;
  readonly personMinutes: number;
  readonly trimSeriesCount: number;
  readonly trimSeriesTitles: readonly string[];
}

export interface WeeklyExecutiveDigestModel {
  readonly locale: WeeklyScorecardLocale;
  readonly bounds: VietnamWeekBounds;
  readonly meetingsAvailable: boolean;
  readonly decisionsAvailable: boolean;
  readonly actionsAvailable: boolean;
  readonly meetingsCount: WowMetricDelta;
  readonly durationMinutes: WowMetricDelta;
  readonly decisionsCount: WowMetricDelta;
  readonly actions: WeeklyActionDigestMetrics;
  readonly crmProjectLinkage: WowPercentageDelta;
  readonly transcriptCoverage: WowPercentageDelta;
  readonly entityHighlights: readonly WeeklyEntityHighlight[];
  readonly trackerTerms: readonly WeeklyDigestTrackerItem[];
  readonly loadSummary: WeeklyDigestLoadSummary | null;
  readonly highlights: readonly WeeklyHighlightClip[];
}

export interface ComputeWeeklyDigestInput {
  readonly meetings?: readonly MeetingListItem[] | undefined;
  readonly decisions?: DecisionRegister | undefined;
  readonly openActions?: OpenActionItemsResponse | undefined;
  readonly trackerWeek?: TrackerWeek | undefined;
  readonly loadWeek?: LoadWeek | undefined;
  readonly highlights?: readonly HighlightReelItem[] | undefined;
  readonly nowMs?: number | undefined;
  readonly locale?: WeeklyScorecardLocale | undefined;
}

function makeWowDelta(thisWeek: number, lastWeek: number): WowMetricDelta {
  const delta = thisWeek - lastWeek;
  const deltaPct = lastWeek > 0 ? Math.round((delta / lastWeek) * 100) : null;
  return { thisWeek, lastWeek, delta, deltaPct };
}

function fallbackEntityName(kind: WeeklyEntityKind, locale: WeeklyScorecardLocale): string {
  if (locale === 'en') {
    if (kind === 'deal') return 'CRM Deal';
    if (kind === 'party') return 'Customer';
    return 'Project';
  }
  if (kind === 'deal') return 'Cơ hội CRM';
  if (kind === 'party') return 'Khách hàng';
  return 'Dự án';
}

function fallbackSpeakerName(locale: WeeklyScorecardLocale): string {
  return locale === 'en' ? 'Speaker' : 'Người nói';
}

function fallbackMeetingTitle(locale: WeeklyScorecardLocale): string {
  return locale === 'en' ? 'Untitled meeting' : 'Cuộc họp chưa đặt tên';
}

/**
 * Filters multi-meeting Highlight Reel items to the current Vietnam UTC+7 Mon-Sun week
 * and scrubs all titles, speakers, quotes, and author labels.
 */
export function filterHighlightsToVietnamWeek(
  items: readonly HighlightReelItem[] | null | undefined,
  bounds: VietnamWeekBounds,
  locale: WeeklyScorecardLocale = 'vi',
): WeeklyHighlightClip[] {
  if (!Array.isArray(items) || items.length === 0) return [];
  const filtered: WeeklyHighlightClip[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const meetingDay = toVietnamDay(item.meetingStartedAt);
    if (!isDayInRange(meetingDay, bounds.thisWeekStart, bounds.thisWeekEnd) || meetingDay === null) {
      continue;
    }
    const startSec = safeNonNegativeInt(item.startSeconds);
    const endSec = Math.max(startSec, safeNonNegativeInt(item.endSeconds));
    const quote = scrubExecutiveText(item.quote, locale);
    if (quote === '') continue;
    const meetingTitle = scrubExecutiveText(item.meetingTitle, locale) || fallbackMeetingTitle(locale);
    const speakerLabel = scrubExecutiveText(item.speakerLabel, locale) || fallbackSpeakerName(locale);
    const markedBy = scrubExecutiveText(item.markedBy, locale) || null;
    filtered.push({
      highlightId: item.highlightId,
      meetingId: item.meetingId,
      meetingTitle,
      meetingDay,
      startSeconds: startSec,
      endSeconds: endSec,
      timestampLabel: formatScorecardClock(startSec),
      speakerLabel,
      quote,
      markedBy,
    });
  }
  return filtered.sort((a, b) => {
    if (a.meetingDay !== b.meetingDay) return b.meetingDay.localeCompare(a.meetingDay);
    if (a.meetingId !== b.meetingId) return a.meetingId.localeCompare(b.meetingId);
    return a.startSeconds - b.startSeconds;
  });
}

/**
 * Computes the Vietnam UTC+7 Mon-Sun Week-over-Week (WoW) Executive Digest strictly from
 * already-fetched dashboard queries (zero extra RPCs).
 */
export function computeWeeklyExecutiveDigest(
  input: ComputeWeeklyDigestInput,
): WeeklyExecutiveDigestModel {
  const locale = input.locale ?? 'vi';
  const bounds = getVietnamWeekBounds(input.nowMs);
  const meetingsAvailable = Array.isArray(input.meetings);
  const decisionsAvailable = input.decisions !== undefined;
  const actionsAvailable = input.openActions !== undefined;

  const meetingsList = Array.isArray(input.meetings) ? input.meetings : [];
  const thisWeekMeetings: MeetingListItem[] = [];
  const lastWeekMeetings: MeetingListItem[] = [];
  const thisWeekMeetingMap = new Map<string, MeetingListItem>();
  const lastWeekMeetingIds = new Set<string>();

  let thisWeekSeconds = 0;
  let lastWeekSeconds = 0;
  let linkedThisWeek = 0;
  let linkedLastWeek = 0;
  let transcribedThisWeek = 0;
  let transcribedLastWeek = 0;

  for (const m of meetingsList) {
    if (!m || typeof m !== 'object') continue;
    const day = meetingHeldDay(m);
    const secs = safeNonNegativeInt(m.lengthSeconds);
    const hasLink = Array.isArray(m.links) && m.links.length > 0;
    const hasTranscript = m.hasTranscript === true;
    if (isDayInRange(day, bounds.thisWeekStart, bounds.thisWeekEnd)) {
      thisWeekMeetings.push(m);
      thisWeekMeetingMap.set(m.id, m);
      thisWeekSeconds += secs;
      if (hasLink) linkedThisWeek += 1;
      if (hasTranscript) transcribedThisWeek += 1;
    } else if (isDayInRange(day, bounds.lastWeekStart, bounds.lastWeekEnd)) {
      lastWeekMeetings.push(m);
      lastWeekMeetingIds.add(m.id);
      lastWeekSeconds += secs;
      if (hasLink) linkedLastWeek += 1;
      if (hasTranscript) transcribedLastWeek += 1;
    }
  }

  // Published decisions WoW counts + mapping to this week's meetings for entity rollups.
  let decisionsThisWeek = 0;
  let decisionsLastWeek = 0;
  const decisionsByMeetingId = new Map<string, string[]>();
  if (input.decisions && Array.isArray(input.decisions.rows)) {
    for (const row of input.decisions.rows) {
      if (!row || typeof row !== 'object') continue;
      const day = DAY_RE.test(row.heldOn) ? row.heldOn : toVietnamDay(row.heldAt);
      if (isDayInRange(day, bounds.thisWeekStart, bounds.thisWeekEnd)) {
        decisionsThisWeek += 1;
        const cleanText = scrubExecutiveText(row.text, locale);
        const existing = decisionsByMeetingId.get(row.meetingId) ?? [];
        if (cleanText !== '') existing.push(cleanText);
        decisionsByMeetingId.set(row.meetingId, existing);
      } else if (isDayInRange(day, bounds.lastWeekStart, bounds.lastWeekEnd)) {
        decisionsLastWeek += 1;
      }
    }
  }

  // Open actions metrics.
  const actionRows = input.openActions && Array.isArray(input.openActions.rows) ? input.openActions.rows : [];
  let overdueInRows = 0;
  let dueThisWeekInRows = 0;
  let unassignedInRows = 0;
  let thisWeekMeetingsActions = 0;
  let lastWeekMeetingsActions = 0;

  for (const row of actionRows) {
    if (!row || typeof row !== 'object') continue;
    if (row.overdue) overdueInRows += 1;
    if (!row.assigned) unassignedInRows += 1;
    if (isDayInRange(row.whenDate, bounds.thisWeekStart, bounds.thisWeekEnd)) {
      dueThisWeekInRows += 1;
    }
    if (thisWeekMeetingMap.has(row.meetingId)) {
      thisWeekMeetingsActions += 1;
    } else if (lastWeekMeetingIds.has(row.meetingId)) {
      lastWeekMeetingsActions += 1;
    } else {
      const heldDay = toVietnamDay(row.heldAt);
      if (isDayInRange(heldDay, bounds.thisWeekStart, bounds.thisWeekEnd)) {
        thisWeekMeetingsActions += 1;
      } else if (isDayInRange(heldDay, bounds.lastWeekStart, bounds.lastWeekEnd)) {
        lastWeekMeetingsActions += 1;
      }
    }
  }

  const openCount = input.openActions
    ? Math.max(safeNonNegativeInt(input.openActions.totalOpen), actionRows.length)
    : 0;
  const overdueCount = input.openActions
    ? Math.max(safeNonNegativeInt(input.openActions.overdueCount), overdueInRows)
    : 0;
  const dueThisWeekCount =
    input.openActions && typeof input.openActions.thisWeekCount === 'number' && Number.isFinite(input.openActions.thisWeekCount)
      ? safeNonNegativeInt(input.openActions.thisWeekCount)
      : dueThisWeekInRows;

  // Build lookup of known display names from filter options as backup if a link name is blank.
  const knownNames = new Map<string, string>();
  const registerOption = (kind: WeeklyEntityKind, id: string, name: string) => {
    const cleanId = normalizeUuid(id);
    const cleanName = scrubExecutiveText(name, locale);
    if (cleanId && cleanName !== '') {
      knownNames.set(`${kind}:${cleanId}`, cleanName);
    }
  };
  if (input.openActions) {
    for (const opt of input.openActions.dealOptions ?? []) registerOption('deal', opt.id, opt.name);
    for (const opt of input.openActions.partyOptions ?? []) registerOption('party', opt.id, opt.name);
    for (const opt of input.openActions.projectOptions ?? []) registerOption('project', opt.id, opt.name);
  }
  if (input.decisions) {
    for (const opt of input.decisions.dealOptions ?? []) registerOption('deal', opt.id, opt.name);
    for (const opt of input.decisions.projectOptions ?? []) registerOption('project', opt.id, opt.name);
  }

  // Group this week's meetings, decisions, and open/overdue actions by linked Deal / Customer / Project.
  interface EntityAccumulator {
    kind: WeeklyEntityKind;
    id: string;
    displayName: string;
    meetingIds: Set<string>;
    decisionsCount: number;
    openActionIds: Set<string>;
    overdueActionIds: Set<string>;
    latestMeetingDay: string;
    latestMeetingId: string | null;
    latestMeetingTitle: string | null;
    latestDecisionText: string | null;
  }

  const entityMap = new Map<string, EntityAccumulator>();
  const ensureEntity = (kind: WeeklyEntityKind, rawId: string, rawName: string): EntityAccumulator | null => {
    const id = normalizeUuid(rawId);
    if (id === null) return null;
    const key = `${kind}:${id}`;
    const existing = entityMap.get(key);
    const candidateName =
      scrubExecutiveText(rawName, locale) ||
      knownNames.get(key) ||
      fallbackEntityName(kind, locale);
    if (existing) {
      if (existing.displayName === fallbackEntityName(kind, locale) && candidateName !== fallbackEntityName(kind, locale)) {
        existing.displayName = candidateName;
      }
      return existing;
    }
    const created: EntityAccumulator = {
      kind,
      id,
      displayName: candidateName,
      meetingIds: new Set<string>(),
      decisionsCount: 0,
      openActionIds: new Set<string>(),
      overdueActionIds: new Set<string>(),
      latestMeetingDay: '',
      latestMeetingId: null,
      latestMeetingTitle: null,
      latestDecisionText: null,
    };
    entityMap.set(key, created);
    return created;
  };

  for (const m of thisWeekMeetings) {
    if (!Array.isArray(m.links) || m.links.length === 0) continue;
    const day = meetingHeldDay(m) ?? '';
    const title = scrubExecutiveText(m.title, locale) || fallbackMeetingTitle(locale);
    const meetingDecisions = decisionsByMeetingId.get(m.id) ?? [];

    for (const link of m.links) {
      if (!link || (link.kind !== 'deal' && link.kind !== 'party' && link.kind !== 'project')) continue;
      const acc = ensureEntity(link.kind, link.id, link.name);
      if (!acc) continue;
      if (!acc.meetingIds.has(m.id)) {
        acc.meetingIds.add(m.id);
        acc.decisionsCount += meetingDecisions.length;
        if (day >= acc.latestMeetingDay) {
          acc.latestMeetingDay = day;
          acc.latestMeetingId = m.id;
          acc.latestMeetingTitle = title;
        }
        if (acc.latestDecisionText === null && meetingDecisions.length > 0) {
          acc.latestDecisionText = meetingDecisions[0] ?? null;
        }
      }
    }
  }

  for (const row of actionRows) {
    if (!row || typeof row !== 'object') continue;
    const linkedFromMeeting = thisWeekMeetingMap.get(row.meetingId)?.links ?? [];
    const directLinks = Array.isArray(row.links) && row.links.length > 0 ? row.links : linkedFromMeeting;
    const heldDay = toVietnamDay(row.heldAt);
    const relevantToThisWeek =
      thisWeekMeetingMap.has(row.meetingId) ||
      isDayInRange(heldDay, bounds.thisWeekStart, bounds.thisWeekEnd) ||
      isDayInRange(row.whenDate, bounds.thisWeekStart, bounds.thisWeekEnd) ||
      row.overdue;

    for (const link of directLinks) {
      if (!link || (link.kind !== 'deal' && link.kind !== 'party' && link.kind !== 'project')) continue;
      const key = `${link.kind}:${normalizeUuid(link.id) ?? ''}`;
      // Attach to entities already active this week, or entities with overdue/due-this-week actions.
      if (!entityMap.has(key) && !relevantToThisWeek) continue;
      const acc = ensureEntity(link.kind, link.id, link.name);
      if (!acc) continue;
      acc.openActionIds.add(row.id);
      if (row.overdue) {
        acc.overdueActionIds.add(row.id);
      }
    }
  }

  const entityHighlights: WeeklyEntityHighlight[] = [...entityMap.entries()]
    .map(([key, acc]) => ({
      key,
      kind: acc.kind,
      id: acc.id,
      displayName: acc.displayName,
      meetingsCount: acc.meetingIds.size,
      decisionsCount: acc.decisionsCount,
      openActionsCount: acc.openActionIds.size,
      overdueActionsCount: acc.overdueActionIds.size,
      latestMeetingId: acc.latestMeetingId,
      latestMeetingTitle: acc.latestMeetingTitle,
      latestDecisionText: acc.latestDecisionText,
    }))
    .sort((a, b) => {
      if (b.overdueActionsCount !== a.overdueActionsCount) return b.overdueActionsCount - a.overdueActionsCount;
      if (b.meetingsCount !== a.meetingsCount) return b.meetingsCount - a.meetingsCount;
      if (b.decisionsCount !== a.decisionsCount) return b.decisionsCount - a.decisionsCount;
      if (b.openActionsCount !== a.openActionsCount) return b.openActionsCount - a.openActionsCount;
      return a.displayName.localeCompare(b.displayName, locale === 'vi' ? 'vi' : 'en');
    })
    .slice(0, ENTITY_ROLLUP_UI_MAX);

  const trackerTerms: WeeklyDigestTrackerItem[] =
    input.trackerWeek && Array.isArray(input.trackerWeek.terms)
      ? input.trackerWeek.terms
          .map((t) => ({
            term: scrubExecutiveText(t.term, locale),
            count: safeNonNegativeInt(t.count),
          }))
          .filter((t) => t.term !== '' && t.count > 0)
          .slice(0, 6)
      : [];

  const loadSummary: WeeklyDigestLoadSummary | null = input.loadWeek
    ? {
        weekStart: input.loadWeek.weekStart,
        weekEnd: input.loadWeek.weekEnd,
        meetings: safeNonNegativeInt(input.loadWeek.meetings),
        personMinutes: safeNonNegativeInt(input.loadWeek.personMinutes),
        trimSeriesCount: Array.isArray(input.loadWeek.series) ? input.loadWeek.series.length : 0,
        trimSeriesTitles: Array.isArray(input.loadWeek.series)
          ? input.loadWeek.series
              .map((s) => scrubExecutiveText(s.title, locale) || fallbackMeetingTitle(locale))
              .slice(0, 5)
          : [],
      }
    : null;

  const thisWeekMinutes = Math.round(thisWeekSeconds / 60);
  const lastWeekMinutes = Math.round(lastWeekSeconds / 60);
  const linkageThisPct = pctOf(linkedThisWeek, thisWeekMeetings.length);
  const linkageLastPct = pctOf(linkedLastWeek, lastWeekMeetings.length);
  const transcriptThisPct = pctOf(transcribedThisWeek, thisWeekMeetings.length);
  const transcriptLastPct = pctOf(transcribedLastWeek, lastWeekMeetings.length);

  return {
    locale,
    bounds,
    meetingsAvailable,
    decisionsAvailable,
    actionsAvailable,
    meetingsCount: makeWowDelta(thisWeekMeetings.length, lastWeekMeetings.length),
    durationMinutes: makeWowDelta(thisWeekMinutes, lastWeekMinutes),
    decisionsCount: makeWowDelta(decisionsThisWeek, decisionsLastWeek),
    actions: {
      available: actionsAvailable,
      openCount,
      overdueCount,
      dueThisWeekCount,
      unassignedCount: unassignedInRows,
      thisWeekMeetingsActions,
      lastWeekMeetingsActions,
    },
    crmProjectLinkage: {
      thisWeekPct: linkageThisPct,
      lastWeekPct: linkageLastPct,
      deltaPoints: linkageThisPct - linkageLastPct,
      thisWeekCount: linkedThisWeek,
      thisWeekTotal: thisWeekMeetings.length,
      lastWeekCount: linkedLastWeek,
      lastWeekTotal: lastWeekMeetings.length,
    },
    transcriptCoverage: {
      thisWeekPct: transcriptThisPct,
      lastWeekPct: transcriptLastPct,
      deltaPoints: transcriptThisPct - transcriptLastPct,
      thisWeekCount: transcribedThisWeek,
      thisWeekTotal: thisWeekMeetings.length,
      lastWeekCount: transcribedLastWeek,
      lastWeekTotal: lastWeekMeetings.length,
    },
    entityHighlights,
    trackerTerms,
    loadSummary,
    highlights: filterHighlightsToVietnamWeek(input.highlights, bounds, locale),
  };
}

export function formatSignedDelta(delta: number, suffix = ''): string {
  if (delta > 0) return `+${delta}${suffix}`;
  if (delta < 0) return `${delta}${suffix}`;
  return `0${suffix}`;
}

export function formatCompactDuration(minutes: number, locale: WeeklyScorecardLocale): string {
  const safe = safeNonNegativeInt(minutes);
  const h = Math.floor(safe / 60);
  const m = safe % 60;
  if (locale === 'en') {
    if (h === 0) return `${m}m`;
    if (m === 0) return `${h}h`;
    return `${h}h ${m}m`;
  }
  if (h === 0) return `${m} phút`;
  if (m === 0) return `${h} giờ`;
  return `${h} giờ ${m} phút`;
}

function entityKindLabel(kind: WeeklyEntityKind, locale: WeeklyScorecardLocale): string {
  if (locale === 'en') {
    if (kind === 'deal') return 'Deal';
    if (kind === 'party') return 'Customer';
    return 'Project';
  }
  if (kind === 'deal') return 'Cơ hội';
  if (kind === 'party') return 'Khách hàng';
  return 'Dự án';
}

/**
 * Formats a scrubbed plain-text Weekly Executive Digest ready to paste into Zalo or Email (100% AI-off).
 */
export function formatWeeklyDigestZaloText(model: WeeklyExecutiveDigestModel): string {
  const isEn = model.locale === 'en';
  const lines: string[] = [];

  lines.push(
    isEn
      ? `WEEKLY MEETINGS EXECUTIVE DIGEST (${model.bounds.thisWeekStart} to ${model.bounds.thisWeekEnd}, UTC+7)`
      : `BÁO CÁO ĐIỀU HÀNH CUỘC HỌP TUẦN (${model.bounds.thisWeekStart} đến ${model.bounds.thisWeekEnd}, UTC+7)`,
  );
  lines.push(
    isEn
      ? `Compared vs last week (${model.bounds.lastWeekStart} to ${model.bounds.lastWeekEnd})`
      : `So với tuần trước (${model.bounds.lastWeekStart} đến ${model.bounds.lastWeekEnd})`,
  );
  lines.push('');

  lines.push(isEn ? '1. Week-over-Week Summary' : '1. Chỉ số tổng quan tuần này vs tuần trước');
  lines.push(
    isEn
      ? `- Meetings: ${model.meetingsCount.thisWeek} (${formatSignedDelta(model.meetingsCount.delta)} vs last week: ${model.meetingsCount.lastWeek})`
      : `- Số cuộc họp: ${model.meetingsCount.thisWeek} (${formatSignedDelta(model.meetingsCount.delta)} so với tuần trước: ${model.meetingsCount.lastWeek})`,
  );
  lines.push(
    isEn
      ? `- Total duration: ${formatCompactDuration(model.durationMinutes.thisWeek, 'en')} (${formatSignedDelta(model.durationMinutes.delta, 'm')} vs last week)`
      : `- Tổng thời lượng: ${formatCompactDuration(model.durationMinutes.thisWeek, 'vi')} (${formatSignedDelta(model.durationMinutes.delta, ' phút')} so với tuần trước)`,
  );
  if (model.decisionsAvailable) {
    lines.push(
      isEn
        ? `- Published decisions: ${model.decisionsCount.thisWeek} (${formatSignedDelta(model.decisionsCount.delta)} vs last week: ${model.decisionsCount.lastWeek})`
        : `- Quyết định đã công bố: ${model.decisionsCount.thisWeek} (${formatSignedDelta(model.decisionsCount.delta)} so với tuần trước: ${model.decisionsCount.lastWeek})`,
    );
  }
  if (model.actionsAvailable) {
    lines.push(
      isEn
        ? `- Action items: ${model.actions.openCount} open, ${model.actions.overdueCount} overdue, ${model.actions.dueThisWeekCount} due this week, ${model.actions.unassignedCount} unassigned`
        : `- Đầu việc sau họp: ${model.actions.openCount} đang mở, ${model.actions.overdueCount} quá hạn, ${model.actions.dueThisWeekCount} đến hạn tuần này, ${model.actions.unassignedCount} chưa gán`,
    );
  }
  lines.push(
    isEn
      ? `- CRM / Project linkage: ${model.crmProjectLinkage.thisWeekPct}% (${formatSignedDelta(model.crmProjectLinkage.deltaPoints, ' pts')} vs last week)`
      : `- Tỷ lệ gắn CRM / Dự án: ${model.crmProjectLinkage.thisWeekPct}% (${formatSignedDelta(model.crmProjectLinkage.deltaPoints, ' điểm %')} so với tuần trước)`,
  );
  lines.push(
    isEn
      ? `- Transcript coverage: ${model.transcriptCoverage.thisWeekPct}% (${formatSignedDelta(model.transcriptCoverage.deltaPoints, ' pts')} vs last week)`
      : `- Độ phủ bản gỡ băng: ${model.transcriptCoverage.thisWeekPct}% (${formatSignedDelta(model.transcriptCoverage.deltaPoints, ' điểm %')} so với tuần trước)`,
  );

  if (model.entityHighlights.length > 0) {
    lines.push('');
    lines.push(isEn ? '2. Customer / Deal / Project Highlights' : '2. Điểm nhấn theo Khách hàng / Cơ hội / Dự án');
    for (const item of model.entityHighlights.slice(0, ENTITY_ROLLUP_EXPORT_MAX)) {
      const kind = entityKindLabel(item.kind, model.locale);
      const summary = isEn
        ? `[${kind}] ${item.displayName}: ${item.meetingsCount} meetings, ${item.decisionsCount} decisions, ${item.openActionsCount} open (${item.overdueActionsCount} overdue)`
        : `[${kind}] ${item.displayName}: ${item.meetingsCount} cuộc họp, ${item.decisionsCount} quyết định, ${item.openActionsCount} việc mở (${item.overdueActionsCount} quá hạn)`;
      lines.push(`- ${summary}`);
      if (item.latestDecisionText) {
        lines.push(
          isEn
            ? `  Latest decision: ${item.latestDecisionText}`
            : `  Quyết định gần nhất: ${item.latestDecisionText}`,
        );
      }
    }
  }

  if (model.trackerTerms.length > 0) {
    lines.push('');
    lines.push(isEn ? '3. Weekly Tracked Keywords' : '3. Từ khóa nổi bật trong tuần');
    lines.push(`- ${model.trackerTerms.map((t) => `${t.term} (${t.count})`).join(', ')}`);
  }

  if (model.loadSummary) {
    lines.push('');
    lines.push(isEn ? '4. Recurring Meeting Load (Owner/Admin)' : '4. Tín hiệu lịch họp định kỳ (Chủ sở hữu/Quản trị)');
    lines.push(
      isEn
        ? `- Weekly person-time: ${formatCompactDuration(model.loadSummary.personMinutes, 'en')} across ${model.loadSummary.meetings} meetings; ${model.loadSummary.trimSeriesCount} recurring series flagged to review.`
        : `- Tổng thời lượng nhân sự tuần: ${formatCompactDuration(model.loadSummary.personMinutes, 'vi')} qua ${model.loadSummary.meetings} cuộc họp; ${model.loadSummary.trimSeriesCount} chuỗi họp định kỳ cần xem xét tinh gọn.`,
    );
  }

  if (model.highlights.length > 0) {
    lines.push('');
    lines.push(isEn ? '5. This Week 5+1 Highlights' : '5. Điểm nhấn 5+1 tuần này');
    for (const clip of model.highlights.slice(0, HIGHLIGHTS_EXPORT_MAX)) {
      lines.push(`- [${clip.timestampLabel}] ${clip.meetingTitle} (${clip.speakerLabel}): "${clip.quote}"`);
    }
  }

  lines.push('');
  lines.push(
    isEn
      ? 'Generated locally from published Ludy meeting data (no AI required; PII, IDs, and links scrubbed).'
      : 'Tổng hợp cục bộ từ dữ liệu cuộc họp đã công bố trên Ludy (không cần AI; đã ẩn thông tin nhạy cảm, mã ID và liên kết).',
  );

  return scrubExecutiveMultiline(lines.join('\n'), model.locale);
}

/**
 * Formats a scrubbed Markdown (.md) Weekly Executive Digest report.
 */
export function formatWeeklyDigestMarkdown(model: WeeklyExecutiveDigestModel): string {
  const isEn = model.locale === 'en';
  const lines: string[] = [];

  lines.push(
    isEn
      ? `# Weekly Meetings Executive Digest (${model.bounds.thisWeekStart} to ${model.bounds.thisWeekEnd})`
      : `# Báo cáo điều hành cuộc họp tuần (${model.bounds.thisWeekStart} đến ${model.bounds.thisWeekEnd})`,
  );
  lines.push('');
  lines.push(
    isEn
      ? `Timezone: Vietnam (UTC+7, Mon-Sun) | Comparison window: ${model.bounds.lastWeekStart} to ${model.bounds.lastWeekEnd}`
      : `Múi giờ: Việt Nam (UTC+7, Thứ Hai - Chủ Nhật) | Tuần so sánh: ${model.bounds.lastWeekStart} đến ${model.bounds.lastWeekEnd}`,
  );
  lines.push('');
  lines.push(isEn ? '## 1. Week-over-Week KPIs' : '## 1. Chỉ số so sánh tuần này vs tuần trước');
  lines.push('');
  lines.push(
    isEn
      ? '| Metric | This Week | Last Week | Delta |'
      : '| Chỉ số | Tuần này | Tuần trước | Chênh lệch |',
  );
  lines.push('| --- | ---: | ---: | ---: |');
  lines.push(
    isEn
      ? `| Meetings | ${model.meetingsCount.thisWeek} | ${model.meetingsCount.lastWeek} | ${formatSignedDelta(model.meetingsCount.delta)} |`
      : `| Số cuộc họp | ${model.meetingsCount.thisWeek} | ${model.meetingsCount.lastWeek} | ${formatSignedDelta(model.meetingsCount.delta)} |`,
  );
  lines.push(
    isEn
      ? `| Total duration | ${formatCompactDuration(model.durationMinutes.thisWeek, 'en')} | ${formatCompactDuration(model.durationMinutes.lastWeek, 'en')} | ${formatSignedDelta(model.durationMinutes.delta, 'm')} |`
      : `| Tổng thời lượng | ${formatCompactDuration(model.durationMinutes.thisWeek, 'vi')} | ${formatCompactDuration(model.durationMinutes.lastWeek, 'vi')} | ${formatSignedDelta(model.durationMinutes.delta, ' phút')} |`,
  );
  if (model.decisionsAvailable) {
    lines.push(
      isEn
        ? `| Published decisions | ${model.decisionsCount.thisWeek} | ${model.decisionsCount.lastWeek} | ${formatSignedDelta(model.decisionsCount.delta)} |`
        : `| Quyết định đã công bố | ${model.decisionsCount.thisWeek} | ${model.decisionsCount.lastWeek} | ${formatSignedDelta(model.decisionsCount.delta)} |`,
    );
  }
  lines.push(
    isEn
      ? `| CRM / Project linkage | ${model.crmProjectLinkage.thisWeekPct}% | ${model.crmProjectLinkage.lastWeekPct}% | ${formatSignedDelta(model.crmProjectLinkage.deltaPoints, ' pts')} |`
      : `| Tỷ lệ gắn CRM / Dự án | ${model.crmProjectLinkage.thisWeekPct}% | ${model.crmProjectLinkage.lastWeekPct}% | ${formatSignedDelta(model.crmProjectLinkage.deltaPoints, ' điểm %')} |`,
  );
  lines.push(
    isEn
      ? `| Transcript coverage | ${model.transcriptCoverage.thisWeekPct}% | ${model.transcriptCoverage.lastWeekPct}% | ${formatSignedDelta(model.transcriptCoverage.deltaPoints, ' pts')} |`
      : `| Độ phủ bản gỡ băng | ${model.transcriptCoverage.thisWeekPct}% | ${model.transcriptCoverage.lastWeekPct}% | ${formatSignedDelta(model.transcriptCoverage.deltaPoints, ' điểm %')} |`,
  );

  if (model.actionsAvailable) {
    lines.push('');
    lines.push(isEn ? '## 2. Action Items Snapshot' : '## 2. Tình hình đầu việc sau họp');
    lines.push('');
    lines.push(isEn ? `- Open actions: **${model.actions.openCount}**` : `- Việc đang mở: **${model.actions.openCount}**`);
    lines.push(isEn ? `- Overdue: **${model.actions.overdueCount}**` : `- Quá hạn: **${model.actions.overdueCount}**`);
    lines.push(isEn ? `- Due this week: **${model.actions.dueThisWeekCount}**` : `- Đến hạn tuần này: **${model.actions.dueThisWeekCount}**`);
    lines.push(isEn ? `- Unassigned: **${model.actions.unassignedCount}**` : `- Chưa gán nhiệm vụ: **${model.actions.unassignedCount}**`);
  }

  lines.push('');
  lines.push(isEn ? '## 3. Customer / Deal / Project Highlights' : '## 3. Điểm nhấn theo Khách hàng / Cơ hội / Dự án');
  lines.push('');
  if (model.entityHighlights.length === 0) {
    lines.push(
      isEn
        ? '_No linked Customer, Deal, or Project activity recorded this week._'
        : '_Chưa có hoạt động gắn Khách hàng, Cơ hội hay Dự án trong tuần này._',
    );
  } else {
    for (const item of model.entityHighlights.slice(0, ENTITY_ROLLUP_EXPORT_MAX)) {
      const kind = entityKindLabel(item.kind, model.locale);
      lines.push(
        isEn
          ? `- **${item.displayName}** (${kind}): ${item.meetingsCount} meetings, ${item.decisionsCount} decisions, ${item.openActionsCount} open actions (${item.overdueActionsCount} overdue)`
          : `- **${item.displayName}** (${kind}): ${item.meetingsCount} cuộc họp, ${item.decisionsCount} quyết định, ${item.openActionsCount} việc mở (${item.overdueActionsCount} quá hạn)`,
      );
      if (item.latestDecisionText) {
        lines.push(`  - ${isEn ? 'Decision' : 'Quyết định'}: ${item.latestDecisionText}`);
      }
    }
  }

  if (model.trackerTerms.length > 0) {
    lines.push('');
    lines.push(isEn ? '## 4. Weekly Tracked Keywords' : '## 4. Từ khóa nổi bật trong tuần');
    lines.push('');
    for (const t of model.trackerTerms) {
      lines.push(`- ${t.term}: ${t.count}`);
    }
  }

  if (model.loadSummary) {
    lines.push('');
    lines.push(isEn ? '## 5. Recurring Series Load (Owner/Admin)' : '## 5. Tín hiệu tinh gọn chuỗi họp định kỳ');
    lines.push('');
    lines.push(
      isEn
        ? `- Person-time: ${formatCompactDuration(model.loadSummary.personMinutes, 'en')} across ${model.loadSummary.meetings} meetings`
        : `- Thời lượng nhân sự: ${formatCompactDuration(model.loadSummary.personMinutes, 'vi')} qua ${model.loadSummary.meetings} cuộc họp`,
    );
    for (const title of model.loadSummary.trimSeriesTitles) {
      lines.push(`- ${title}`);
    }
  }

  if (model.highlights.length > 0) {
    lines.push('');
    lines.push(isEn ? '## 6. This Week 5+1 Highlights' : '## 6. Điểm nhấn 5+1 tuần này');
    lines.push('');
    for (const clip of model.highlights.slice(0, HIGHLIGHTS_EXPORT_MAX)) {
      lines.push(`- \`[${clip.timestampLabel}]\` **${clip.meetingTitle}** (${clip.speakerLabel}): "${clip.quote}"`);
    }
  }

  return scrubExecutiveMultiline(lines.join('\n'), model.locale);
}

const WEEKLY_PRINT_CSS = `
@page { size: A4 portrait; margin: 14mm; }
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 20px;
  font-family: 'Be Vietnam Pro', ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
  font-size: 12px;
  line-height: 1.5;
  color: CanvasText;
  background: Canvas;
  color-scheme: light;
}
.wd-sheet {
  max-width: 780px;
  margin: 0 auto;
  background: Canvas;
  color: CanvasText;
  border: 1px solid color-mix(in srgb, currentColor 18%, transparent);
  border-radius: 8px;
  padding: 24px 28px;
}
.wd-hint {
  max-width: 780px;
  margin: 0 auto 12px;
  font-size: 12px;
  color: color-mix(in srgb, CanvasText 75%, Canvas);
}
.wd-header {
  border-bottom: 1px solid color-mix(in srgb, currentColor 20%, transparent);
  padding-bottom: 12px;
  margin-bottom: 16px;
}
.wd-title { margin: 0 0 4px; font-size: 18px; font-weight: 700; }
.wd-subtitle { margin: 0; font-size: 12px; color: color-mix(in srgb, CanvasText 75%, Canvas); }
.wd-section { margin-top: 16px; }
.wd-section-title { margin: 0 0 8px; font-size: 14px; font-weight: 600; }
.wd-table { width: 100%; border-collapse: collapse; margin-top: 6px; }
.wd-table th, .wd-table td {
  border: 1px solid color-mix(in srgb, currentColor 18%, transparent);
  padding: 6px 8px;
  text-align: left;
  vertical-align: top;
}
.wd-table th { background: color-mix(in srgb, currentColor 4%, Canvas); font-weight: 600; }
.wd-num { text-align: right; font-variant-numeric: tabular-nums; }
.wd-list { margin: 6px 0 0; padding-left: 18px; }
.wd-list li { margin-bottom: 6px; }
.wd-muted { color: color-mix(in srgb, CanvasText 72%, Canvas); font-size: 12px; }
.wd-footer {
  margin-top: 20px;
  padding-top: 10px;
  border-top: 1px solid color-mix(in srgb, currentColor 18%, transparent);
  display: flex;
  justify-content: space-between;
  font-size: 12px;
  color: color-mix(in srgb, CanvasText 70%, Canvas);
}
@media print {
  body { background: Canvas; padding: 0; }
  .wd-no-print { display: none !important; }
  .wd-sheet { border: 0; border-radius: 0; padding: 0; max-width: none; }
}
`;

/**
 * Builds a standalone, CSP-safe, XSS-escaped A4 HTML document for Print / Export PDF.
 * Zero inline `<script>`, zero inline event handlers, zero inline `style="..."` attributes,
 * and every dynamic value is scrubbed for PII/UUIDs/tokens/media URLs before HTML-escaping.
 */
export function buildWeeklyDigestPrintHtml(model: WeeklyExecutiveDigestModel): string {
  const isEn = model.locale === 'en';
  const lang = isEn ? 'en' : 'vi';
  const title = isEn
    ? `Weekly Meetings Executive Digest (${model.bounds.thisWeekStart} to ${model.bounds.thisWeekEnd})`
    : `Báo cáo điều hành cuộc họp tuần (${model.bounds.thisWeekStart} đến ${model.bounds.thisWeekEnd})`;
  const subtitle = isEn
    ? `Vietnam UTC+7 (Mon-Sun) | Compared with ${model.bounds.lastWeekStart} to ${model.bounds.lastWeekEnd}`
    : `Múi giờ Việt Nam UTC+7 (Thứ Hai - Chủ Nhật) | So sánh với ${model.bounds.lastWeekStart} đến ${model.bounds.lastWeekEnd}`;
  const printHint = isEn
    ? 'Press Ctrl+P / Cmd+P and choose "Save as PDF" (A4) to export.'
    : 'Nhấn Ctrl+P / Cmd+P và chọn "Lưu dưới dạng PDF" (khổ A4) để xuất báo cáo.';

  const esc = (raw: string) => escapeHtml(scrubExecutiveText(raw, model.locale));

  const kpiRows: Array<[string, string, string, string]> = [
    [
      isEn ? 'Meetings' : 'Số cuộc họp',
      String(model.meetingsCount.thisWeek),
      String(model.meetingsCount.lastWeek),
      formatSignedDelta(model.meetingsCount.delta),
    ],
    [
      isEn ? 'Total duration' : 'Tổng thời lượng',
      formatCompactDuration(model.durationMinutes.thisWeek, model.locale),
      formatCompactDuration(model.durationMinutes.lastWeek, model.locale),
      formatSignedDelta(model.durationMinutes.delta, isEn ? 'm' : ' phút'),
    ],
  ];
  if (model.decisionsAvailable) {
    kpiRows.push([
      isEn ? 'Published decisions' : 'Quyết định đã công bố',
      String(model.decisionsCount.thisWeek),
      String(model.decisionsCount.lastWeek),
      formatSignedDelta(model.decisionsCount.delta),
    ]);
  }
  kpiRows.push([
    isEn ? 'CRM / Project linkage' : 'Tỷ lệ gắn CRM / Dự án',
    `${model.crmProjectLinkage.thisWeekPct}%`,
    `${model.crmProjectLinkage.lastWeekPct}%`,
    formatSignedDelta(model.crmProjectLinkage.deltaPoints, isEn ? ' pts' : ' điểm %'),
  ]);
  kpiRows.push([
    isEn ? 'Transcript coverage' : 'Độ phủ bản gỡ băng',
    `${model.transcriptCoverage.thisWeekPct}%`,
    `${model.transcriptCoverage.lastWeekPct}%`,
    formatSignedDelta(model.transcriptCoverage.deltaPoints, isEn ? ' pts' : ' điểm %'),
  ]);

  const kpiRowsHtml = kpiRows
    .map(
      ([label, curr, prev, delta]) =>
        `<tr><td>${esc(label)}</td><td class="wd-num">${esc(curr)}</td><td class="wd-num">${esc(prev)}</td><td class="wd-num">${esc(delta)}</td></tr>`,
    )
    .join('');

  const actionsHtml = model.actionsAvailable
    ? `<section class="wd-section">
  <h2 class="wd-section-title">${esc(isEn ? '2. Action Items Snapshot' : '2. Tình hình đầu việc sau họp')}</h2>
  <ul class="wd-list">
    <li>${esc(isEn ? `Open actions: ${model.actions.openCount}` : `Việc đang mở: ${model.actions.openCount}`)}</li>
    <li>${esc(isEn ? `Overdue: ${model.actions.overdueCount}` : `Quá hạn: ${model.actions.overdueCount}`)}</li>
    <li>${esc(isEn ? `Due this week: ${model.actions.dueThisWeekCount}` : `Đến hạn tuần này: ${model.actions.dueThisWeekCount}`)}</li>
    <li>${esc(isEn ? `Unassigned: ${model.actions.unassignedCount}` : `Chưa gán nhiệm vụ: ${model.actions.unassignedCount}`)}</li>
  </ul>
</section>`
    : '';

  const entitiesHtml =
    model.entityHighlights.length > 0
      ? `<table class="wd-table">
    <thead>
      <tr>
        <th scope="col">${esc(isEn ? 'Type' : 'Nhóm')}</th>
        <th scope="col">${esc(isEn ? 'Name' : 'Tên hiển thị')}</th>
        <th scope="col" class="wd-num">${esc(isEn ? 'Meetings' : 'Cuộc họp')}</th>
        <th scope="col" class="wd-num">${esc(isEn ? 'Decisions' : 'Quyết định')}</th>
        <th scope="col" class="wd-num">${esc(isEn ? 'Open / Overdue' : 'Mở / Quá hạn')}</th>
      </tr>
    </thead>
    <tbody>
      ${model.entityHighlights
        .slice(0, ENTITY_ROLLUP_EXPORT_MAX)
        .map(
          (item) =>
            `<tr><td>${esc(entityKindLabel(item.kind, model.locale))}</td><td>${esc(item.displayName)}${item.latestDecisionText ? `<div class="wd-muted">${esc(item.latestDecisionText)}</div>` : ''}</td><td class="wd-num">${item.meetingsCount}</td><td class="wd-num">${item.decisionsCount}</td><td class="wd-num">${item.openActionsCount} / ${item.overdueActionsCount}</td></tr>`,
        )
        .join('')}
    </tbody>
  </table>`
      : `<p class="wd-muted">${esc(isEn ? 'No linked Customer, Deal, or Project activity this week.' : 'Chưa có hoạt động gắn Khách hàng, Cơ hội hay Dự án trong tuần này.')}</p>`;

  const highlightsHtml =
    model.highlights.length > 0
      ? `<section class="wd-section">
  <h2 class="wd-section-title">${esc(isEn ? '4. This Week 5+1 Highlights' : '4. Điểm nhấn 5+1 tuần này')}</h2>
  <ul class="wd-list">
    ${model.highlights
      .slice(0, HIGHLIGHTS_EXPORT_MAX)
      .map(
        (clip) =>
          `<li><strong>[${esc(clip.timestampLabel)}] ${esc(clip.meetingTitle)}</strong> (${esc(clip.speakerLabel)}): &ldquo;${esc(clip.quote)}&rdquo;</li>`,
      )
      .join('')}
  </ul>
</section>`
      : '';

  const loadHtml = model.loadSummary
    ? `<section class="wd-section">
  <h2 class="wd-section-title">${esc(isEn ? '5. Recurring Meeting Load (Owner/Admin)' : '5. Tín hiệu tinh gọn lịch họp định kỳ')}</h2>
  <p>${esc(
    isEn
      ? `Weekly person-time: ${formatCompactDuration(model.loadSummary.personMinutes, 'en')} across ${model.loadSummary.meetings} meetings (${model.loadSummary.trimSeriesCount} recurring series to review).`
      : `Thời lượng nhân sự tuần: ${formatCompactDuration(model.loadSummary.personMinutes, 'vi')} qua ${model.loadSummary.meetings} cuộc họp (${model.loadSummary.trimSeriesCount} chuỗi họp cần xem xét).`,
  )}</p>
</section>`
    : '';

  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; font-src 'self'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="light">
<title>${esc(title)}</title>
<style>${WEEKLY_PRINT_CSS}</style>
</head>
<body>
<div class="wd-hint wd-no-print">${esc(printHint)}</div>
<article class="wd-sheet" lang="${lang}">
  <header class="wd-header">
    <h1 class="wd-title">${esc(title)}</h1>
    <p class="wd-subtitle">${esc(subtitle)}</p>
  </header>
  <section class="wd-section">
    <h2 class="wd-section-title">${esc(isEn ? '1. Week-over-Week KPIs' : '1. Chỉ số tổng quan tuần này vs tuần trước')}</h2>
    <table class="wd-table">
      <thead>
        <tr>
          <th scope="col">${esc(isEn ? 'Metric' : 'Chỉ số')}</th>
          <th scope="col" class="wd-num">${esc(isEn ? 'This Week' : 'Tuần này')}</th>
          <th scope="col" class="wd-num">${esc(isEn ? 'Last Week' : 'Tuần trước')}</th>
          <th scope="col" class="wd-num">${esc(isEn ? 'Delta' : 'Chênh lệch')}</th>
        </tr>
      </thead>
      <tbody>${kpiRowsHtml}</tbody>
    </table>
  </section>
  ${actionsHtml}
  <section class="wd-section">
    <h2 class="wd-section-title">${esc(isEn ? '3. Customer / Deal / Project Highlights' : '3. Điểm nhấn theo Khách hàng / Cơ hội / Dự án')}</h2>
    ${entitiesHtml}
  </section>
  ${highlightsHtml}
  ${loadHtml}
  <footer class="wd-footer">
    <span>${esc(isEn ? 'Ludy Meetings Weekly Digest (AI-off local export)' : 'Báo cáo tuần Ludy Meetings (xuất cục bộ, không cần AI)')}</span>
    <span>UTC+7 (Asia/Ho_Chi_Minh)</span>
  </footer>
</article>
</body>
</html>`;
}

export function weeklyDigestFilename(weekStart: string, extension: 'md' | 'html'): string {
  const safeDay = DAY_RE.test(weekStart) ? weekStart : 'weekly';
  return `bao-cao-tuan-cuoc-hop-${safeDay}.${extension}`;
}

export function callScorecardFilename(meetingTitle: string, locale: WeeklyScorecardLocale): string {
  const clean = scrubExecutiveText(meetingTitle, locale)
    .replaceAll('đ', 'd')
    .replaceAll('Đ', 'D')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36)
    .replace(/-+$/g, '');
  const slug = clean || 'meeting';
  return `bang-diem-cuoc-goi-${slug}.md`;
}

/** Downloads a UTF-8 text file (.md or .html) via Blob URL and revokes it safely. */
export function downloadTextFile(content: string, filename: string, mimeType: string): boolean {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return false;
  }
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  if (anchor.style) {
    anchor.style.display = 'none';
  }
  if (document.body && typeof document.body.appendChild === 'function') {
    document.body.appendChild(anchor);
  }
  try {
    anchor.click();
    return true;
  } catch {
    return false;
  } finally {
    try {
      if (typeof anchor.remove === 'function') {
        anchor.remove();
      } else if (document.body && typeof document.body.removeChild === 'function') {
        document.body.removeChild(anchor);
      }
    } catch {
      // Ignore detach errors.
    }
    setTimeout(() => {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore revoke errors.
      }
    }, BLOB_REVOKE_DELAY_MS);
  }
}

/**
 * Opens a standalone CSP-safe HTML document in a new tab (opener cleared, location.replace)
 * for A4 Print / Save as PDF, falling back to an offline `.html` download when popups are blocked.
 * Returns `'opened'` if a tab opened, `'downloaded'` if fallback download ran, or `'failed'`.
 */
export function openPrintableHtmlDocument(
  html: string,
  fallbackFilename: string,
): 'opened' | 'downloaded' | 'failed' {
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return 'failed';
  }
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  let win: Window | null = null;
  try {
    if (typeof window !== 'undefined' && typeof window.open === 'function') {
      win = window.open('', '_blank');
      if (win) {
        try {
          win.opener = null;
        } catch {
          // Ignore read-only opener.
        }
        win.location.replace(url);
        setTimeout(() => {
          try {
            URL.revokeObjectURL(url);
          } catch {
            // Ignore revoke errors.
          }
        }, BLOB_REVOKE_DELAY_MS);
        return 'opened';
      }
    }
  } catch {
    try {
      win?.close();
    } catch {
      // Ignore close errors.
    }
  }
  try {
    URL.revokeObjectURL(url);
  } catch {
    // Ignore revoke errors.
  }
  return downloadTextFile(html, fallbackFilename, 'text/html;charset=utf-8') ? 'downloaded' : 'failed';
}

// =============================================================================
// Interactive Sales / CS Call Scorecard Rubric Engine (0-100 Score & Grades)
// =============================================================================

const CS_TITLE_PATTERNS: readonly RegExp[] = [
  /\bcskh\b/,
  /\bcham soc\b/,
  /\bgia han\b/,
  /\bonboarding\b/,
  /\btrien khai\b/,
  /\bho tro\b/,
  /\bkhieu nai\b/,
  /\bbao tri\b/,
  /\brenewal\b/,
  /\bsupport\b/,
  /\bcustomer success\b/,
  /\bqbr\b/,
  /\bretention\b/,
  /\bchurn\b/,
  /\bupsell\b/,
];

const SALES_TITLE_PATTERNS: readonly RegExp[] = [
  /\bsales\b/,
  /\bban hang\b/,
  /\bchao gia\b/,
  /\bbao gia\b/,
  /\bdemo\b/,
  /\bdiscovery\b/,
  /\btu van\b/,
  /\bchot hop dong\b/,
  /\bbant\b/,
  /\bpitch\b/,
  /\bproposal\b/,
  /\bprospect\b/,
  /\bkhach hang moi\b/,
];

const CS_DISCOVERY_PATTERNS: readonly RegExp[] = [
  /\bhai long\b/,
  /\btrai nghiem\b/,
  /\bsu dung\b/,
  /\bphan hoi\b/,
  /\bhieu qua\b/,
  /\bsatisfaction\b/,
  /\bcsat\b/,
  /\bhealth\b/,
  /\badoption\b/,
  /\busage\b/,
  /\bfeedback\b/,
  /\bnhu cau\b/,
  /\bkho khan\b/,
];

const CS_RENEWAL_SCOPE_PATTERNS: readonly RegExp[] = [
  /\bgia han\b/,
  /\bgoi dich vu\b/,
  /\bnang cap\b/,
  /\bhop dong\b/,
  /\bngan sach\b/,
  /\bbao gia\b/,
  /\bchi phi\b/,
  /\bpham vi\b/,
  /\brenewal\b/,
  /\bsubscription\b/,
  /\bplan\b/,
  /\bupgrade\b/,
  /\bpricing\b/,
  /\bscope\b/,
];

const CS_RISK_PATTERNS: readonly RegExp[] = [
  /\brui ro\b/,
  /\bvuong mac\b/,
  /\bloi\b/,
  /\bcham\b/,
  /\bkhieu nai\b/,
  /\bngung\b/,
  /\bhuy\b/,
  /\blo ngai\b/,
  /\bban khoan\b/,
  /\bchurn\b/,
  /\bescalat\w*\b/,
  /\bissue\b/,
  /\bblocker\b/,
  /\brisk\b/,
  /\bconcern\b/,
];

const DECISION_PATTERNS: readonly RegExp[] = [
  /\bquyet dinh\b/,
  /\bthong nhat\b/,
  /\bchot\b/,
  /\bcam ket\b/,
  /\bbuoc tiep theo\b/,
  /\bse gui\b/,
  /\bphu trach\b/,
  /\bdecided\b/,
  /\bagreed\b/,
  /\bnext step\b/,
  /\baction item\b/,
  /\bfollow up\b/,
];

function matchesAnyPattern(text: string, patterns: readonly RegExp[]): boolean {
  if (text === '') return false;
  for (const re of patterns) {
    if (re.test(text)) return true;
  }
  return false;
}

/**
 * Deterministically chooses the default Call Scorecard rubric mode from cached meeting links
 * and meeting title (zero extra RPCs).
 */
export function detectDefaultRubricMode(input: {
  readonly links?: readonly MeetingLink[] | null | undefined;
  readonly meetingTitle?: string | null | undefined;
}): CallRubricMode {
  const links = Array.isArray(input.links) ? input.links : [];
  if (links.some((l) => l && l.kind === 'deal')) {
    return 'sales_bant_vn';
  }
  const normalizedTitle = normalizeScorecardText(input.meetingTitle ?? '');
  if (matchesAnyPattern(normalizedTitle, CS_TITLE_PATTERNS)) {
    return 'cs_renewal';
  }
  if (matchesAnyPattern(normalizedTitle, SALES_TITLE_PATTERNS)) {
    return 'sales_bant_vn';
  }
  if (links.some((l) => l && l.kind === 'party')) {
    return 'cs_renewal';
  }
  return 'general';
}

export interface LinkedCrmContextChip {
  readonly id: string;
  readonly kind: 'deal' | 'party';
  readonly displayName: string;
}

/**
 * Extracts linked Deal / Customer chips from already-cached `meetings.links.list` rows
 * without ever leaking raw UUIDs in visible labels.
 */
export function extractLinkedCrmContext(
  links: readonly MeetingLink[] | null | undefined,
  locale: WeeklyScorecardLocale = 'vi',
): LinkedCrmContextChip[] {
  if (!Array.isArray(links) || links.length === 0) return [];
  const seen = new Set<string>();
  const chips: LinkedCrmContextChip[] = [];
  for (const link of links) {
    if (!link || (link.kind !== 'deal' && link.kind !== 'party')) continue;
    const id = normalizeUuid(link.targetId);
    if (id === null) continue;
    const key = `${link.kind}:${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const label = scrubExecutiveText(link.label, locale) || fallbackEntityName(link.kind, locale);
    chips.push({ id, kind: link.kind, displayName: label });
  }
  return chips;
}

export interface CallRubricDimension {
  readonly id: RubricDimensionId;
  readonly weight: number;
  readonly autoStatus: RubricDimensionStatus;
  readonly override: RubricManualOverride | null;
  readonly effectiveStatus: RubricDimensionStatus;
  readonly score: number;
  readonly citationSeconds: number | null;
  readonly citationLabel: string | null;
}

export interface CallScorecardRubricModel {
  readonly mode: CallRubricMode;
  readonly defaultMode: CallRubricMode;
  readonly score: number;
  readonly maxScore: number;
  readonly grade: CallScorecardGrade;
  readonly dimensions: readonly CallRubricDimension[];
  readonly manualOverrideCount: number;
  readonly linkedCrmContext: readonly LinkedCrmContextChip[];
  readonly meetingTitle: string;
}

export interface BuildCallRubricInput {
  readonly baseModel: MeetingCoachingScorecardModel;
  readonly segments: readonly TranscriptSegment[];
  readonly isRecorder: boolean;
  readonly results?: MeetingResults | null | undefined;
  readonly links?: readonly MeetingLink[] | null | undefined;
  readonly mode?: CallRubricMode | null | undefined;
  readonly overrides?: RubricOverridesMap | undefined;
  readonly locale?: WeeklyScorecardLocale | undefined;
}

function checklistStatusToRubric(status: 'covered' | 'partial' | 'missing' | undefined): RubricDimensionStatus {
  if (status === 'covered') return 'passed';
  if (status === 'partial') return 'partial';
  return 'needs_work';
}

function scoreForStatus(status: RubricDimensionStatus): number {
  if (status === 'passed') return RUBRIC_DIMENSION_WEIGHT;
  if (status === 'partial') return RUBRIC_PARTIAL_SCORE;
  return 0;
}

export function gradeForRubricScore(score: number): CallScorecardGrade {
  if (score >= RUBRIC_GOOD_THRESHOLD) return 'good';
  if (score >= RUBRIC_FAIR_THRESHOLD) return 'fair';
  return 'needs_improvement';
}

interface VisibleSeg {
  readonly startSeconds: number;
  readonly text: string;
  readonly normalized: string;
}

function collectVisibleSegmentsForRubric(
  segments: readonly TranscriptSegment[],
  isRecorder: boolean,
): VisibleSeg[] {
  if (!Array.isArray(segments)) return [];
  const out: VisibleSeg[] = [];
  for (const seg of segments) {
    if (!seg || typeof seg !== 'object') continue;
    // ADR-0047: non-recorders read published segments only.
    if (!isRecorder && seg.stage !== 'published') continue;
    if (
      typeof seg.startSeconds !== 'number' ||
      typeof seg.endSeconds !== 'number' ||
      !Number.isFinite(seg.startSeconds) ||
      !Number.isFinite(seg.endSeconds) ||
      seg.startSeconds < 0 ||
      seg.endSeconds <= seg.startSeconds
    ) {
      continue;
    }
    const cleanText = scrubExecutiveText(seg.text);
    if (cleanText === '') continue;
    out.push({
      startSeconds: seg.startSeconds,
      text: cleanText,
      normalized: normalizeScorecardText(cleanText),
    });
  }
  out.sort((a, b) => a.startSeconds - b.startSeconds);
  return out;
}

function collectVisibleDecisionsAndItems(
  results: MeetingResults | null | undefined,
  isRecorder: boolean,
): { decisionsCount: number; confirmedItemsCount: number; corpusNormalized: string; firstActionSeconds: number | null } {
  if (!results) {
    return { decisionsCount: 0, confirmedItemsCount: 0, corpusNormalized: '', firstActionSeconds: null };
  }
  const views = isRecorder ? [results.published, results.draft] : [results.published];
  let decisionsCount = 0;
  const textParts: string[] = [];
  for (const view of views) {
    if (!view) continue;
    if (!isRecorder && view.stage !== 'published') continue;
    if (typeof view.summary === 'string' && view.summary.trim() !== '') {
      textParts.push(view.summary);
    }
    if (Array.isArray(view.decisions)) {
      for (const d of view.decisions) {
        if (typeof d === 'string' && d.trim() !== '') {
          decisionsCount += 1;
          textParts.push(d);
        }
      }
    }
  }
  let confirmedItemsCount = 0;
  let firstActionSeconds: number | null = null;
  const items: readonly ActionItemView[] = Array.isArray(results.items) ? results.items : [];
  for (const item of items) {
    if (!item || item.status === 'dismissed') continue;
    if (!isRecorder && item.stage !== 'published') continue;
    const hasOwner =
      (typeof item.whoUserId === 'string' && item.whoUserId.trim() !== '') ||
      (typeof item.who === 'string' && item.who.trim() !== '');
    if (hasOwner) confirmedItemsCount += 1;
    if (
      firstActionSeconds === null &&
      typeof item.transcriptSeconds === 'number' &&
      Number.isFinite(item.transcriptSeconds) &&
      item.transcriptSeconds >= 0
    ) {
      firstActionSeconds = item.transcriptSeconds;
    }
  }
  return {
    decisionsCount,
    confirmedItemsCount,
    corpusNormalized: normalizeScorecardText(textParts.join(' ')),
    firstActionSeconds,
  };
}

function findPatternMatch(
  segments: readonly VisibleSeg[],
  patterns: readonly RegExp[],
  minutesCorpus: string,
): { status: RubricDimensionStatus; citationSeconds: number | null } {
  let hits = 0;
  let firstSeconds: number | null = null;
  for (const seg of segments) {
    if (matchesAnyPattern(seg.normalized, patterns)) {
      hits += 1;
      if (firstSeconds === null) firstSeconds = seg.startSeconds;
    }
  }
  const inMinutes = matchesAnyPattern(minutesCorpus, patterns);
  if (hits >= 2 || (hits >= 1 && inMinutes)) {
    return { status: 'passed', citationSeconds: firstSeconds };
  }
  if (hits >= 1 || inMinutes) {
    return { status: 'partial', citationSeconds: firstSeconds };
  }
  return { status: 'needs_work', citationSeconds: null };
}

/**
 * Builds the 5-dimension transparent 0-100 Call Scorecard Rubric model with manual override support.
 */
export function buildCallScorecardRubric(input: BuildCallRubricInput): CallScorecardRubricModel {
  const locale = input.locale ?? 'vi';
  const defaultMode = detectDefaultRubricMode({
    links: input.links,
    meetingTitle: input.baseModel.meetingTitle,
  });
  const mode: CallRubricMode =
    input.mode && (CALL_RUBRIC_MODES as readonly string[]).includes(input.mode)
      ? input.mode
      : defaultMode;

  const visibleSegments = collectVisibleSegmentsForRubric(input.segments, input.isRecorder);
  const minutesInfo = collectVisibleDecisionsAndItems(input.results, input.isRecorder);

  const byChecklistId = new Map(input.baseModel.checklist.map((item) => [item.id, item]));
  const needsItem = byChecklistId.get('needs');
  const pricingItem = byChecklistId.get('pricing');
  const objectionsItem = byChecklistId.get('objections');
  const timelineItem = byChecklistId.get('timeline');
  const nextStepItem = byChecklistId.get('next_step');

  // 1. Discovery / CSAT
  let discoveryAuto: RubricDimensionStatus;
  let discoveryCite: number | null;
  if (mode === 'cs_renewal') {
    const csDiscovery = findPatternMatch(visibleSegments, CS_DISCOVERY_PATTERNS, minutesInfo.corpusNormalized);
    discoveryAuto = csDiscovery.status;
    discoveryCite = csDiscovery.citationSeconds ?? needsItem?.citation?.startSeconds ?? null;
  } else {
    discoveryAuto = checklistStatusToRubric(needsItem?.status);
    discoveryCite = needsItem?.citation?.startSeconds ?? null;
  }

  // 2. Pricing / Budget / Scope
  let pricingAuto: RubricDimensionStatus;
  let pricingCite: number | null;
  if (mode === 'cs_renewal') {
    const csScope = findPatternMatch(visibleSegments, CS_RENEWAL_SCOPE_PATTERNS, minutesInfo.corpusNormalized);
    pricingAuto = csScope.status;
    pricingCite = csScope.citationSeconds ?? pricingItem?.citation?.startSeconds ?? null;
  } else {
    pricingAuto = checklistStatusToRubric(pricingItem?.status);
    pricingCite = pricingItem?.citation?.startSeconds ?? null;
  }

  // 3. Objections / Risk
  let objectionsAuto: RubricDimensionStatus;
  let objectionsCite: number | null;
  if (mode === 'cs_renewal') {
    const csRisk = findPatternMatch(visibleSegments, CS_RISK_PATTERNS, minutesInfo.corpusNormalized);
    objectionsAuto = csRisk.status;
    objectionsCite = csRisk.citationSeconds ?? objectionsItem?.citation?.startSeconds ?? null;
  } else {
    objectionsAuto = checklistStatusToRubric(objectionsItem?.status);
    objectionsCite = objectionsItem?.citation?.startSeconds ?? null;
  }

  // 4. Talk/Listen & Questions
  const { balanceStatus, longestMonologue, questionCadence } = input.baseModel;
  let talkAuto: RubricDimensionStatus;
  if (
    balanceStatus === 'balanced' &&
    !longestMonologue.exceedsThreshold &&
    questionCadence.totalQuestions >= 2
  ) {
    talkAuto = 'passed';
  } else if (
    balanceStatus === 'balanced' ||
    balanceStatus === 'slightly_tilted' ||
    questionCadence.totalQuestions >= 1
  ) {
    talkAuto = 'partial';
  } else {
    talkAuto = 'needs_work';
  }
  const firstQuestionSeg = visibleSegments.find(
    (s) => s.text.includes('?') || /\b(?:duoc khong|nhu the nao|khi nao|bao gio)\b/.test(s.normalized),
  );
  const talkCite = longestMonologue.exceedsThreshold
    ? longestMonologue.startSeconds
    : (firstQuestionSeg?.startSeconds ?? visibleSegments[0]?.startSeconds ?? null);

  // 5. Decisions & Confirmed Next Steps
  let decisionsAuto: RubricDimensionStatus;
  let decisionsCite: number | null =
    minutesInfo.firstActionSeconds ??
    nextStepItem?.citation?.startSeconds ??
    timelineItem?.citation?.startSeconds ??
    null;

  const hasConfirmedNextStep = nextStepItem?.status === 'covered' || minutesInfo.confirmedItemsCount > 0;
  const hasDecisionOrTimeline =
    minutesInfo.decisionsCount > 0 ||
    timelineItem?.status === 'covered' ||
    matchesAnyPattern(minutesInfo.corpusNormalized, DECISION_PATTERNS);

  if (hasConfirmedNextStep && (hasDecisionOrTimeline || nextStepItem?.status === 'covered')) {
    decisionsAuto = 'passed';
  } else if (
    hasConfirmedNextStep ||
    hasDecisionOrTimeline ||
    nextStepItem?.status === 'partial' ||
    timelineItem?.status === 'partial'
  ) {
    decisionsAuto = 'partial';
  } else {
    decisionsAuto = 'needs_work';
  }
  if (decisionsCite === null) {
    const decisionSeg = visibleSegments.find((s) => matchesAnyPattern(s.normalized, DECISION_PATTERNS));
    decisionsCite = decisionSeg?.startSeconds ?? null;
  }

  const rawDims: Array<{
    id: RubricDimensionId;
    autoStatus: RubricDimensionStatus;
    citationSeconds: number | null;
  }> = [
    { id: 'discovery_csat', autoStatus: discoveryAuto, citationSeconds: discoveryCite },
    { id: 'pricing_scope', autoStatus: pricingAuto, citationSeconds: pricingCite },
    { id: 'objections_risk', autoStatus: objectionsAuto, citationSeconds: objectionsCite },
    { id: 'talk_questions', autoStatus: talkAuto, citationSeconds: talkCite },
    { id: 'decisions_next_steps', autoStatus: decisionsAuto, citationSeconds: decisionsCite },
  ];

  const overrides = input.overrides ?? {};
  let totalScore = 0;
  let manualOverrideCount = 0;
  const dimensions: CallRubricDimension[] = rawDims.map((dim) => {
    const rawOverride = overrides[dim.id];
    const override: RubricManualOverride | null =
      rawOverride === 'passed' || rawOverride === 'needs_work' ? rawOverride : null;
    if (override !== null) manualOverrideCount += 1;
    const effectiveStatus: RubricDimensionStatus = override ?? dim.autoStatus;
    const score = scoreForStatus(effectiveStatus);
    totalScore += score;
    return {
      id: dim.id,
      weight: RUBRIC_DIMENSION_WEIGHT,
      autoStatus: dim.autoStatus,
      override,
      effectiveStatus,
      score,
      citationSeconds: dim.citationSeconds,
      citationLabel: dim.citationSeconds !== null ? formatScorecardClock(dim.citationSeconds) : null,
    };
  });

  return {
    mode,
    defaultMode,
    score: totalScore,
    maxScore: RUBRIC_DIMENSION_IDS.length * RUBRIC_DIMENSION_WEIGHT,
    grade: gradeForRubricScore(totalScore),
    dimensions,
    manualOverrideCount,
    linkedCrmContext: extractLinkedCrmContext(input.links, locale),
    meetingTitle: scrubExecutiveText(input.baseModel.meetingTitle, locale),
  };
}

export interface CallRubricCopyLabels {
  readonly modeLabels: Record<CallRubricMode, string>;
  readonly gradeLabels: Record<CallScorecardGrade, string>;
  readonly statusLabels: Record<RubricDimensionStatus, string>;
  readonly dimensionTitles: Record<CallRubricMode, Record<RubricDimensionId, string>>;
  readonly dimensionHints: Record<CallRubricMode, Record<RubricDimensionId, string>>;
}

export const CALL_RUBRIC_COPY: Record<WeeklyScorecardLocale, CallRubricCopyLabels> = {
  vi: {
    modeLabels: {
      sales_bant_vn: 'Sales B2B (BANT-VN)',
      cs_renewal: 'CSKH & Gia hạn',
      general: 'Tổng quát',
    },
    gradeLabels: {
      good: 'Tốt',
      fair: 'Khá',
      needs_improvement: 'Cần cải thiện',
    },
    statusLabels: {
      passed: 'Đạt',
      partial: 'Một phần',
      needs_work: 'Cần bổ sung',
    },
    dimensionTitles: {
      sales_bant_vn: {
        discovery_csat: 'Khám phá nhu cầu & vấn đề (Discovery)',
        pricing_scope: 'Ngân sách, báo giá & phạm vi (Budget/Scope)',
        objections_risk: 'Phản biện, băn khoăn & rủi ro (Objections)',
        talk_questions: 'Tỷ lệ nói/nghe & câu hỏi tương tác',
        decisions_next_steps: 'Quyết định chốt & bước tiếp theo có đầu mối',
      },
      cs_renewal: {
        discovery_csat: 'Mức độ hài lòng & sức khỏe khách hàng (CSAT)',
        pricing_scope: 'Phạm vi gói sử dụng & kế hoạch gia hạn',
        objections_risk: 'Vướng mắc, rủi ro rời bỏ & phương án xử lý',
        talk_questions: 'Tỷ lệ lắng nghe & đặt câu hỏi khai thác',
        decisions_next_steps: 'Cam kết hỗ trợ & lịch rà soát tiếp theo',
      },
      general: {
        discovery_csat: 'Làm rõ bối cảnh & mục tiêu cuộc họp',
        pricing_scope: 'Phạm vi, nguồn lực & phương án thực hiện',
        objections_risk: 'Rủi ro, vướng mắc & điểm cần tháo gỡ',
        talk_questions: 'Tỷ lệ nói/nghe & câu hỏi tương tác',
        decisions_next_steps: 'Quyết định đã chốt & đầu việc có người phụ trách',
      },
    },
    dimensionHints: {
      sales_bant_vn: {
        discovery_csat: 'Làm rõ bài toán hiện tại, mục tiêu và điểm nghẽn của khách hàng.',
        pricing_scope: 'Thống nhất phạm vi triển khai, ngân sách dự kiến hoặc khung báo giá.',
        objections_risk: 'Lắng nghe và giải đáp băn khoăn về giá, tiến độ hoặc rủi ro triển khai.',
        talk_questions: 'Cân bằng thời lượng nói (<= 65%), tránh độc thoại > 90 giây và đặt câu hỏi mở.',
        decisions_next_steps: 'Chốt đầu việc tiếp theo kèm người phụ trách và mốc thời gian cụ thể.',
      },
      cs_renewal: {
        discovery_csat: 'Kiểm tra trải nghiệm sử dụng thực tế và giá trị khách hàng đang nhận được.',
        pricing_scope: 'Rà soát gói dịch vụ, nhu cầu nâng cấp hoặc điều kiện gia hạn hợp đồng.',
        objections_risk: 'Nhận diện sớm lỗi, sự chậm trễ hoặc nguy cơ ngừng sử dụng.',
        talk_questions: 'Ưu tiên lắng nghe khách hàng và đặt câu hỏi làm rõ nguyên nhân gốc.',
        decisions_next_steps: 'Xác nhận cam kết xử lý, người phụ trách và lịch cập nhật tiếp theo.',
      },
      general: {
        discovery_csat: 'Mọi người nắm rõ mục tiêu và vấn đề cần giải quyết trong buổi họp.',
        pricing_scope: 'Làm rõ phạm vi công việc, nguồn lực hoặc chi phí liên quan.',
        objections_risk: 'Nêu rõ rủi ro, phụ thuộc hoặc điểm còn băn khoăn.',
        talk_questions: 'Tỷ lệ nói cân bằng giữa các thành viên và có trao đổi hai chiều.',
        decisions_next_steps: 'Ghi nhận quyết định đã thống nhất cùng đầu việc có người phụ trách.',
      },
    },
  },
  en: {
    modeLabels: {
      sales_bant_vn: 'Sales B2B (BANT-VN)',
      cs_renewal: 'CS & Renewal',
      general: 'General',
    },
    gradeLabels: {
      good: 'Strong',
      fair: 'Fair',
      needs_improvement: 'Needs work',
    },
    statusLabels: {
      passed: 'Passed',
      partial: 'Partial',
      needs_work: 'Needs follow-up',
    },
    dimensionTitles: {
      sales_bant_vn: {
        discovery_csat: 'Discovery & customer pain points',
        pricing_scope: 'Budget, pricing & scope',
        objections_risk: 'Objections & risk handling',
        talk_questions: 'Talk/listen balance & questions',
        decisions_next_steps: 'Decisions & confirmed next steps',
      },
      cs_renewal: {
        discovery_csat: 'Customer health & satisfaction (CSAT)',
        pricing_scope: 'Package scope & renewal plan',
        objections_risk: 'Blockers & churn risk handling',
        talk_questions: 'Active listening & discovery questions',
        decisions_next_steps: 'Support commitments & next review',
      },
      general: {
        discovery_csat: 'Meeting context & objectives',
        pricing_scope: 'Scope, resources & approach',
        objections_risk: 'Risks, blockers & concerns',
        talk_questions: 'Talk/listen balance & questions',
        decisions_next_steps: 'Decisions & assigned next steps',
      },
    },
    dimensionHints: {
      sales_bant_vn: {
        discovery_csat: 'Clarified customer pain points, goals, and workflow bottlenecks.',
        pricing_scope: 'Aligned on scope, expected budget, or pricing range.',
        objections_risk: 'Addressed concerns around price, migration, or delivery risks.',
        talk_questions: 'Balanced talk share (<= 65%), avoided > 90s monologues, asked questions.',
        decisions_next_steps: 'Confirmed concrete next steps with owner and timeline.',
      },
      cs_renewal: {
        discovery_csat: 'Checked adoption, satisfaction, and delivered business value.',
        pricing_scope: 'Reviewed subscription scope, expansion options, or renewal terms.',
        objections_risk: 'Surfaced support issues, delays, or churn signals early.',
        talk_questions: 'Listened actively and probed root causes with open questions.',
        decisions_next_steps: 'Confirmed resolution owners and next check-in date.',
      },
      general: {
        discovery_csat: 'Aligned participants on context and goals.',
        pricing_scope: 'Clarified scope, budget, or execution resources.',
        objections_risk: 'Captured risks, dependencies, and open concerns.',
        talk_questions: 'Maintained balanced participation and two-way dialogue.',
        decisions_next_steps: 'Recorded decisions and next steps with clear owners.',
      },
    },
  },
};

/**
 * Formats a scrubbed plain-text Coaching Note & Rubric Scorecard summary for 1-click clipboard copy.
 */
export function formatCallScorecardCopyText(
  rubric: CallScorecardRubricModel,
  coachingNote: string,
  locale: WeeklyScorecardLocale = 'vi',
): string {
  const isEn = locale === 'en';
  const copy = CALL_RUBRIC_COPY[locale];
  const lines: string[] = [];

  const title = rubric.meetingTitle || fallbackMeetingTitle(locale);
  lines.push(
    isEn
      ? `CALL QUALITY SCORECARD: ${title}`
      : `PHIẾU CHẤM ĐIỂM CUỘC GỌI: ${title}`,
  );
  lines.push(
    isEn
      ? `Rubric: ${copy.modeLabels[rubric.mode]} | Score: ${rubric.score}/${rubric.maxScore} (${copy.gradeLabels[rubric.grade]})`
      : `Bộ tiêu chí: ${copy.modeLabels[rubric.mode]} | Điểm: ${rubric.score}/${rubric.maxScore} (${copy.gradeLabels[rubric.grade]})`,
  );

  if (rubric.linkedCrmContext.length > 0) {
    const contextText = rubric.linkedCrmContext
      .map((c) => `${entityKindLabel(c.kind, locale)}: ${c.displayName}`)
      .join(' | ');
    lines.push(isEn ? `CRM context: ${contextText}` : `Bối cảnh CRM: ${contextText}`);
  }

  lines.push('');
  lines.push(isEn ? '5 Dimensions:' : '5 tiêu chí đánh giá:');
  for (const dim of rubric.dimensions) {
    const dimTitle = copy.dimensionTitles[rubric.mode][dim.id];
    const status = copy.statusLabels[dim.effectiveStatus];
    const cite = dim.citationLabel ? ` [${dim.citationLabel}]` : '';
    const manualTag = dim.override !== null ? (isEn ? ' (manual)' : ' (chỉnh thủ công)') : '';
    lines.push(`- [${status}${manualTag}] ${dimTitle} (${dim.score}/${dim.weight})${cite}`);
  }

  const scrubbedNote = scrubExecutiveMultiline(coachingNote, locale);
  if (scrubbedNote !== '') {
    lines.push('');
    lines.push(isEn ? 'Coaching note:' : 'Ghi chú huấn luyện:');
    lines.push(scrubbedNote);
  }

  lines.push('');
  lines.push(
    isEn
      ? 'Self-coaching checklist only; PII, IDs, and links scrubbed; never auto-sent.'
      : 'Phiếu tự rà soát huấn luyện; đã ẩn thông tin nhạy cảm, mã ID và liên kết; không tự động gửi ra ngoài.',
  );

  return scrubExecutiveMultiline(lines.join('\n'), locale);
}

/**
 * Formats a scrubbed Markdown (.md) Coaching Note & Rubric Scorecard export.
 */
export function formatCallScorecardMarkdown(
  rubric: CallScorecardRubricModel,
  coachingNote: string,
  locale: WeeklyScorecardLocale = 'vi',
): string {
  const isEn = locale === 'en';
  const copy = CALL_RUBRIC_COPY[locale];
  const lines: string[] = [];

  const title = rubric.meetingTitle || fallbackMeetingTitle(locale);
  lines.push(isEn ? `# Call Quality Scorecard: ${title}` : `# Phiếu chấm điểm cuộc gọi: ${title}`);
  lines.push('');
  lines.push(
    isEn
      ? `- **Rubric:** ${copy.modeLabels[rubric.mode]}`
      : `- **Bộ tiêu chí:** ${copy.modeLabels[rubric.mode]}`,
  );
  lines.push(
    isEn
      ? `- **Score:** ${rubric.score}/${rubric.maxScore} (${copy.gradeLabels[rubric.grade]})`
      : `- **Tổng điểm:** ${rubric.score}/${rubric.maxScore} (${copy.gradeLabels[rubric.grade]})`,
  );
  if (rubric.linkedCrmContext.length > 0) {
    const contextText = rubric.linkedCrmContext
      .map((c) => `${entityKindLabel(c.kind, locale)}: ${c.displayName}`)
      .join(', ');
    lines.push(isEn ? `- **CRM context:** ${contextText}` : `- **Bối cảnh CRM:** ${contextText}`);
  }

  lines.push('');
  lines.push(isEn ? '## Evaluation Dimensions' : '## Chi tiết 5 tiêu chí');
  lines.push('');
  lines.push(
    isEn
      ? '| Dimension | Status | Score | Timestamp |'
      : '| Tiêu chí | Trạng thái | Điểm | Mốc lời thoại |',
  );
  lines.push('| --- | --- | ---: | --- |');
  for (const dim of rubric.dimensions) {
    const dimTitle = copy.dimensionTitles[rubric.mode][dim.id];
    const status =
      copy.statusLabels[dim.effectiveStatus] +
      (dim.override !== null ? (isEn ? ' (manual)' : ' (thủ công)') : '');
    const cite = dim.citationLabel ? `\`[${dim.citationLabel}]\`` : '-';
    lines.push(`| ${dimTitle} | ${status} | ${dim.score}/${dim.weight} | ${cite} |`);
  }

  const scrubbedNote = scrubExecutiveMultiline(coachingNote, locale);
  if (scrubbedNote !== '') {
    lines.push('');
    lines.push(isEn ? '## Reviewer Coaching Note' : '## Ghi chú huấn luyện');
    lines.push('');
    lines.push(scrubbedNote);
  }

  return scrubExecutiveMultiline(lines.join('\n'), locale);
}
