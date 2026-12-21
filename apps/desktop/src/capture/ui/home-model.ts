// SPDX-License-Identifier: AGPL-3.0-only
// Pure view-state projection from TraySpec for the Ludy Desktop Home window (ludy-desktop://ui/home.html, #8280/#8420/#8536).
import type { TrayIcon, TrayItemId, TraySpec } from '../../tray-model.ts';
import type { MacMicAccessStatus } from '../macos.ts';

export type { MacMicAccessStatus };

export const MAX_HOME_UPCOMING_EVENTS = 5;
export const MAX_HOME_RECENT_MEETINGS = 5;
const MAX_EVENT_ID_CHARS = 64;
const MAX_EVENT_TITLE_CHARS = 160;
const MAX_JOIN_HOST_CHARS = 100;
const MAX_COUNTDOWN_LABEL_CHARS = 64;
const MAX_STATUS_LINE_CHARS = 240;
const MAX_ACTION_LABEL_CHARS = 120;
const MAX_DATE_STR_CHARS = 64;
const MAX_DUE_DATE_CHARS = 32;
const MAX_PREP_DECISIONS = 3;
const MAX_PREP_ACTIONS = 3;
const MAX_PREP_TEXT_CHARS = 140;
const DEFAULT_UPCOMING_TITLE = 'Sự kiện lịch';
const DEFAULT_RECENT_TITLE = 'Cuộc họp';
const IMMINENT_BEFORE_MS = 5 * 60 * 1000;
const IMMINENT_AFTER_MS = 2 * 60 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTROL_WHITESPACE_RE = /[\t\n\r\v\f\u0085\u2028\u2029]+/g;
const CONTROL_AND_BIDI_RE = /[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]+/gu;

function stripLoneSurrogates(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < raw.length ? raw.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += raw[i]! + raw[i + 1]!;
        i += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    out += raw[i]!;
  }
  return out;
}

/**
 * Strips lone UTF-16 surrogates, C0/C1 control characters, and Unicode bidi override/isolate controls,
 * normalizes line/paragraph separators and whitespace to single ASCII spaces, applies NFC normalization,
 * and truncates safely by Unicode code points without splitting surrogate pairs (#10178/#10616).
 */
export function cleanInlineText(raw: string, max: number): string {
  if (typeof raw !== 'string' || !Number.isFinite(max) || max <= 0) return '';
  const limit = Math.floor(max);
  if (limit <= 0) return '';
  const collapsed = stripLoneSurrogates(raw)
    .replace(CONTROL_WHITESPACE_RE, ' ')
    .replace(CONTROL_AND_BIDI_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (collapsed.length === 0) return '';
  const normalized = collapsed.normalize('NFC');
  const bounded = normalized.length > limit * 2 ? normalized.slice(0, limit * 2) : normalized;
  return stripLoneSurrogates(Array.from(bounded).slice(0, limit).join('')).trim();
}

export interface HomeAgendaPrepActionItem {
  title: string;
  dueDate: string | null;
  overdue?: boolean | undefined;
}

export interface HomeAgendaPrep {
  agendaId: string;
  previousMeetingId: string;
  previousMeetingTitle: string;
  previousMeetingDate: string;
  decisions: string[];
  openActions: HomeAgendaPrepActionItem[];
}

export interface HomeAction {
  id: TrayItemId;
  label: string;
  enabled: boolean;
  tone: 'primary' | 'danger' | 'secondary';
}

export type HomeUpcomingCountdownKind = 'in-progress' | 'imminent' | 'upcoming';

export interface HomeUpcomingCountdown {
  readonly kind: HomeUpcomingCountdownKind;
  readonly label: string;
  readonly tone: 'ok' | 'warn' | 'info';
}

export interface HomeUpcomingEvent {
  id: string;
  title: string;
  startsAt: string;
  endsAt: string;
  joinHost: string | null;
  imminent?: boolean | undefined;
  countdown?: HomeUpcomingCountdown | undefined;
  prep?: HomeAgendaPrep | undefined;
}

export type HomeRecentMeetingStatus = 'uploaded' | 'processing' | 'completed' | 'error';

export type HomeRecentFilterId = 'all' | 'ready' | 'processing' | 'error';

export type HomeRecentStatusBucket = Exclude<HomeRecentFilterId, 'all'>;

export interface HomeRecentStatusCounts {
  all: number;
  ready: number;
  processing: number;
  error: number;
}

export interface HomeRecentFilterSpec {
  readonly id: HomeRecentFilterId;
  readonly label: string;
}

export const HOME_RECENT_FILTER_SPECS: readonly HomeRecentFilterSpec[] = [
  { id: 'all', label: 'Tất cả' },
  { id: 'ready', label: 'Sẵn sàng' },
  { id: 'processing', label: 'Đang xử lý' },
  { id: 'error', label: 'Lỗi' },
];

const VALID_HOME_RECENT_STATUSES: ReadonlySet<string> = new Set<HomeRecentMeetingStatus>([
  'uploaded',
  'processing',
  'completed',
  'error',
]);

const VALID_COUNTDOWN_KINDS: ReadonlySet<string> = new Set<HomeUpcomingCountdownKind>([
  'in-progress',
  'imminent',
  'upcoming',
]);

const VALID_COUNTDOWN_TONES: ReadonlySet<string> = new Set<HomeUpcomingCountdown['tone']>([
  'ok',
  'warn',
  'info',
]);

export interface HomeRecentMeeting {
  meetingId: string;
  title: string;
  recordedAtMs: number;
  lengthSeconds: number;
  status?: HomeRecentMeetingStatus | undefined;
}

export interface HomeSanitizedRecentMeeting {
  meetingId: string;
  title: string;
  recordedAtMs: number;
  lengthSeconds: number;
  status: HomeRecentMeetingStatus;
}

export interface HomeMacPermissions {
  microphone: MacMicAccessStatus;
  coreAudioSupported: boolean;
  helperInstalled: boolean;
}

export interface HomeViewContext {
  agendaEnabled?: boolean | undefined;
  upcomingEvents?: readonly HomeUpcomingEvent[] | undefined;
  agendaPrep?: readonly HomeAgendaPrep[] | undefined;
  recentMeetings?: readonly HomeRecentMeeting[] | undefined;
  recentRefreshing?: boolean | undefined;
  macPermissions?: HomeMacPermissions | null | undefined;
  nowMs?: number | undefined;
}

export interface HomeViewState {
  icon: TrayIcon;
  statusLines: string[];
  primaryActions: HomeAction[];
  secondaryActions: HomeAction[];
  agendaEnabled: boolean;
  upcomingEvents: HomeUpcomingEvent[];
  recentMeetings: HomeSanitizedRecentMeeting[];
  recentRefreshing: boolean;
  canRecord: boolean;
  macPermissions: HomeMacPermissions | null;
}

const PRIMARY_ACTION_IDS: ReadonlySet<TrayItemId> = new Set([
  'sign-in',
  'record',
  'resume-record',
  'reconnect-capture',
  'reconnect-d3',
  'restart',
]);

const DANGER_ACTION_IDS: ReadonlySet<TrayItemId> = new Set([
  'stop-record',
  'delete-recordings',
]);

const PRIMARY_ORDER: readonly TrayItemId[] = [
  'resume-record',
  'stop-record',
  'record',
  'sign-in',
  'cancel-sign-in',
  'reconnect-capture',
  'reconnect-d3',
  'retry-recordings',
  'restart',
];

const MINUTE_MS = 60_000;
const VIETNAM_UTC_OFFSET_MS = 7 * 60 * 60 * 1000;
const ISO_DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:[Zz]|([+-])(\d{2}):?(\d{2}))$/;

function isValidGregorianDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth =
    month === 2
      ? isLeap
        ? 29
        : 28
      : month === 4 || month === 6 || month === 9 || month === 11
        ? 30
        : 31;
  return day <= daysInMonth;
}

/** Parses a strict YYYY-MM-DD Gregorian calendar date and returns the canonical key, or null if invalid (#10616). */
export function parseStrictIsoDay(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length !== 10) return null;
  const match = ISO_DATE_ONLY_RE.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  return isValidGregorianDate(year, month, day) ? trimmed : null;
}

/** Parses a strict ISO-8601 timestamp with explicit UTC/offset timezone and valid Gregorian date into epoch ms (#10616). */
export function parseStrictIsoTimestamp(raw: string): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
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
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, ms);
  const utcMs = date.getTime() - offsetMs;
  return Number.isFinite(utcMs) ? utcMs : null;
}

function isValidStrictIsoDateOrTimestamp(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  return parseStrictIsoDay(raw) !== null || parseStrictIsoTimestamp(raw) !== null;
}

/** Returns the YYYY-MM-DD calendar date in Vietnam time (UTC+7, no DST) for a UTC timestamp (#9717). */
export function vietnamDateKey(nowMs: number): string | null {
  if (!Number.isFinite(nowMs)) return null;
  const vn = new Date(nowMs + VIETNAM_UTC_OFFSET_MS);
  if (Number.isNaN(vn.getTime())) return null;
  const y = String(vn.getUTCFullYear()).padStart(4, '0');
  const m = String(vn.getUTCMonth() + 1).padStart(2, '0');
  const d = String(vn.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Reports whether a prep action due date is strictly before today's date in Vietnam time (UTC+7, #9717/#10616). */
export function isPrepActionOverdue(dueDate: string | null | undefined, nowMs: number | undefined): boolean {
  if (typeof dueDate !== 'string' || !dueDate || nowMs === undefined || !Number.isFinite(nowMs)) return false;
  const todayKey = vietnamDateKey(nowMs);
  if (!todayKey) return false;

  const dayKey = parseStrictIsoDay(dueDate);
  if (dayKey !== null) {
    return dayKey < todayKey;
  }

  const parsedMs = parseStrictIsoTimestamp(dueDate);
  if (parsedMs === null) return false;
  const dueKey = vietnamDateKey(parsedMs);
  return dueKey !== null && dueKey < todayKey;
}

/** Formats compact Vietnamese summary counts (e.g. "2 việc · 1 quyết định") for a collapsed prep card header (#9717/#10616). */
export function formatPrepSummaryCounts(prep: Pick<HomeAgendaPrep, 'openActions' | 'decisions'>): string {
  if (!prep || typeof prep !== 'object') return '';
  let actionCount = 0;
  if (Array.isArray(prep.openActions)) {
    for (const action of prep.openActions) {
      if (actionCount >= MAX_PREP_ACTIONS) break;
      if (!action || typeof action !== 'object') continue;
      if (cleanInlineText(action.title, MAX_PREP_TEXT_CHARS) !== '') {
        actionCount += 1;
      }
    }
  }
  let decisionCount = 0;
  if (Array.isArray(prep.decisions)) {
    for (const decision of prep.decisions) {
      if (decisionCount >= MAX_PREP_DECISIONS) break;
      if (cleanInlineText(decision, MAX_PREP_TEXT_CHARS) !== '') {
        decisionCount += 1;
      }
    }
  }
  const parts: string[] = [];
  if (actionCount > 0) parts.push(`${actionCount} việc`);
  if (decisionCount > 0) parts.push(`${decisionCount} quyết định`);
  return parts.join(' · ');
}

function formatVietnamDisplayDate(raw: string): string {
  const dayKey = parseStrictIsoDay(raw);
  if (dayKey !== null) {
    const [y, m, d] = dayKey.split('-');
    return `${d}/${m}/${y}`;
  }
  const parsedMs = parseStrictIsoTimestamp(raw);
  if (parsedMs === null) return '';
  const vnKey = vietnamDateKey(parsedMs);
  if (!vnKey) return '';
  const [y, m, d] = vnKey.split('-');
  return `${d}/${m}/${y}`;
}

// Preserves caller-provided overdue when dueDate is missing/invalid or nowMs is non-finite (#10178/#10616).
function resolvePrepActionOverdue(
  dueDate: string | null | undefined,
  existingOverdue: boolean | undefined,
  nowMs: number | undefined,
): boolean {
  if (nowMs !== undefined && Number.isFinite(nowMs) && isValidStrictIsoDateOrTimestamp(dueDate)) {
    return isPrepActionOverdue(dueDate, nowMs);
  }
  return existingOverdue === true;
}

function recomputePrepOverdue(prep: HomeAgendaPrep, nowMs: number): HomeAgendaPrep {
  if (!Number.isFinite(nowMs) || !Array.isArray(prep.openActions) || prep.openActions.length === 0) return prep;
  let nextActions: HomeAgendaPrepActionItem[] | null = null;
  for (let i = 0; i < prep.openActions.length; i += 1) {
    const action = prep.openActions[i];
    if (!action || typeof action !== 'object') {
      if (nextActions) nextActions.push(action as unknown as HomeAgendaPrepActionItem);
      continue;
    }
    const nextOverdue = resolvePrepActionOverdue(action.dueDate, action.overdue, nowMs);
    const prevOverdue = action.overdue === true;
    if (nextOverdue === prevOverdue) {
      if (nextActions) nextActions.push(action);
      continue;
    }
    if (!nextActions) {
      nextActions = prep.openActions.slice(0, i);
    }
    nextActions.push({
      title: action.title,
      dueDate: action.dueDate,
      ...(nextOverdue ? { overdue: true } : {}),
    });
  }
  if (!nextActions) return prep;
  return { ...prep, openActions: nextActions };
}

/**
 * Formats a Pre-Meeting Prep card into clean Vietnamese plain text for 1-click clipboard copy (#9855/#10616).
 * Marks overdue open actions using Vietnam time (UTC+7) and returns '' when no valid actions or decisions remain.
 */
export function formatHomePrepForCopy(
  prep: HomeAgendaPrep,
  nowMs: number | undefined = undefined,
): string {
  if (!prep || typeof prep !== 'object') return '';

  const actionLines: string[] = [];
  if (Array.isArray(prep.openActions)) {
    for (const action of prep.openActions) {
      if (actionLines.length >= MAX_PREP_ACTIONS) break;
      if (!action || typeof action !== 'object') continue;
      const actionTitle = cleanInlineText(action.title, MAX_PREP_TEXT_CHARS);
      if (!actionTitle) continue;
      const cleanedDueDate =
        typeof action.dueDate === 'string' ? cleanInlineText(action.dueDate, MAX_DUE_DATE_CHARS) : '';
      const validDueDate = isValidStrictIsoDateOrTimestamp(cleanedDueDate) ? cleanedDueDate : null;
      const dueLabel = validDueDate ? formatVietnamDisplayDate(validDueDate) : '';
      const overdue = resolvePrepActionOverdue(validDueDate, action.overdue, nowMs);
      const metaParts: string[] = [];
      if (dueLabel) metaParts.push(`Hạn ${dueLabel}`);
      if (overdue) metaParts.push('Quá hạn');
      actionLines.push(metaParts.length > 0 ? `- ${actionTitle} (${metaParts.join(', ')})` : `- ${actionTitle}`);
    }
  }

  const decisionLines: string[] = [];
  if (Array.isArray(prep.decisions)) {
    for (const d of prep.decisions) {
      if (decisionLines.length >= MAX_PREP_DECISIONS) break;
      const cleaned = cleanInlineText(d, MAX_PREP_TEXT_CHARS);
      if (cleaned !== '') decisionLines.push(`- ${cleaned}`);
    }
  }

  if (actionLines.length === 0 && decisionLines.length === 0) return '';

  const title = cleanInlineText(prep.previousMeetingTitle, MAX_PREP_TEXT_CHARS) || DEFAULT_RECENT_TITLE;
  const cleanedPrevDate =
    typeof prep.previousMeetingDate === 'string'
      ? cleanInlineText(prep.previousMeetingDate, MAX_DATE_STR_CHARS)
      : '';
  const prevDate = cleanedPrevDate ? formatVietnamDisplayDate(cleanedPrevDate) : '';
  const sections: string[] = [prevDate ? `Chuẩn bị họp: ${title} (${prevDate})` : `Chuẩn bị họp: ${title}`];

  if (actionLines.length > 0) {
    sections.push(`Việc còn dở:\n${actionLines.join('\n')}`);
  }
  if (decisionLines.length > 0) {
    sections.push(`Quyết định buổi trước:\n${decisionLines.join('\n')}`);
  }

  return sections.join('\n\n');
}

/** Maps a keyboard digit key ('1'..'4') to the matching Home recent-meeting filter pill (#9855). */
export function resolveHomeRecentFilterKey(key: string): HomeRecentFilterId | null {
  if (key === '1') return 'all';
  if (key === '2') return 'ready';
  if (key === '3') return 'processing';
  if (key === '4') return 'error';
  return null;
}

/** Re-evaluates countdown, imminent, and prep overdue flags for upcoming events at a given timestamp without IPC (#9855/#10178). */
export function recomputeUpcomingEventCountdowns(
  events: readonly HomeUpcomingEvent[],
  nowMs: number,
): HomeUpcomingEvent[] {
  if (!Array.isArray(events)) return [];
  const out: HomeUpcomingEvent[] = [];
  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    const imminent = isImminent(event.startsAt, nowMs);
    const countdown = formatUpcomingCountdown(event.startsAt, event.endsAt, nowMs);
    const prep = event.prep ? recomputePrepOverdue(event.prep, nowMs) : undefined;
    out.push({
      id: event.id,
      title: event.title,
      startsAt: event.startsAt,
      endsAt: event.endsAt,
      joinHost: event.joinHost,
      ...(imminent ? { imminent: true } : {}),
      ...(countdown ? { countdown } : {}),
      ...(prep ? { prep } : {}),
    });
  }
  return out;
}

function isImminentMs(startsAtMs: number | null, nowMs: number | undefined): boolean {
  if (nowMs === undefined || !Number.isFinite(nowMs) || startsAtMs === null) return false;
  const deltaMs = startsAtMs - nowMs;
  return deltaMs <= IMMINENT_BEFORE_MS && deltaMs >= -IMMINENT_AFTER_MS;
}

function isImminent(startsAt: string, nowMs: number | undefined): boolean {
  if (nowMs === undefined || !Number.isFinite(nowMs) || typeof startsAt !== 'string' || startsAt.length === 0) {
    return false;
  }
  return isImminentMs(parseStrictIsoTimestamp(startsAt), nowMs);
}

function formatUpcomingCountdownFromMs(
  startsAtMs: number | null,
  endsAtMs: number | null,
  nowMs: number | undefined,
): HomeUpcomingCountdown | null {
  if (nowMs === undefined || !Number.isFinite(nowMs) || startsAtMs === null) return null;
  const hasValidEnd = endsAtMs !== null && endsAtMs > startsAtMs;

  if (nowMs >= startsAtMs) {
    if (hasValidEnd && nowMs < endsAtMs) {
      return { kind: 'in-progress', label: 'Đang diễn ra', tone: 'ok' };
    }
    return null;
  }

  const deltaMs = startsAtMs - nowMs;
  if (deltaMs < MINUTE_MS) {
    return { kind: 'imminent', label: 'Sắp bắt đầu', tone: 'warn' };
  }

  const minutes = Math.ceil(deltaMs / MINUTE_MS);
  const label =
    minutes < 60
      ? `Còn ${minutes} phút`
      : minutes % 60 === 0
        ? `Còn ${Math.floor(minutes / 60)} giờ`
        : `Còn ${Math.floor(minutes / 60)} giờ ${minutes % 60} phút`;

  if (deltaMs <= IMMINENT_BEFORE_MS) {
    return { kind: 'imminent', label, tone: 'warn' };
  }
  return { kind: 'upcoming', label, tone: 'info' };
}

/**
 * Formats a deterministic countdown badge for an upcoming or active calendar event:
 * - Started and not yet ended -> "Đang diễn ra" (ok)
 * - Starting in under 1 minute -> "Sắp bắt đầu" (warn)
 * - Starting in 1 to 5 minutes -> "Còn X phút" (warn)
 * - Starting in more than 5 minutes -> "Còn X phút" or "Còn X giờ ..." (info)
 * - Already ended or invalid timestamps -> null
 */
export function formatUpcomingCountdown(
  startsAt: string,
  endsAt: string,
  nowMs: number | undefined,
): HomeUpcomingCountdown | null {
  if (nowMs === undefined || !Number.isFinite(nowMs) || typeof startsAt !== 'string' || startsAt.length === 0) {
    return null;
  }
  const startsAtMs = parseStrictIsoTimestamp(startsAt);
  if (startsAtMs === null) return null;
  const endsAtMs = typeof endsAt === 'string' && endsAt.length > 0 ? parseStrictIsoTimestamp(endsAt) : null;
  return formatUpcomingCountdownFromMs(startsAtMs, endsAtMs, nowMs);
}

function sanitizeUpcomingCountdown(raw: HomeUpcomingCountdown | undefined): HomeUpcomingCountdown | null {
  if (!raw || typeof raw !== 'object') return null;
  if (!VALID_COUNTDOWN_KINDS.has(raw.kind) || !VALID_COUNTDOWN_TONES.has(raw.tone)) return null;
  const label = typeof raw.label === 'string' ? cleanInlineText(raw.label, MAX_COUNTDOWN_LABEL_CHARS) : '';
  if (!label) return null;
  return { kind: raw.kind, label, tone: raw.tone };
}

/** Maps a recent meeting server status into one of the three Home filter status buckets. */
export function categorizeHomeRecentStatus(status: HomeRecentMeetingStatus | undefined): HomeRecentStatusBucket {
  if (status === 'completed') return 'ready';
  if (status === 'error') return 'error';
  return 'processing';
}

/** Counts recent meetings across All, Ready, Processing (including uploaded), and Error buckets. */
export function countHomeRecentMeetings(meetings: readonly Pick<HomeRecentMeeting, 'status'>[]): HomeRecentStatusCounts {
  const counts: HomeRecentStatusCounts = {
    all: 0,
    ready: 0,
    processing: 0,
    error: 0,
  };
  if (!Array.isArray(meetings)) return counts;
  for (const item of meetings) {
    if (!item || typeof item !== 'object') continue;
    const bucket = categorizeHomeRecentStatus(item.status);
    counts.all += 1;
    counts[bucket] += 1;
  }
  return counts;
}

/** Filters recent meetings by the selected Home triage status filter. */
export function filterHomeRecentMeetings<T extends Pick<HomeRecentMeeting, 'status'>>(
  meetings: readonly T[],
  filter: HomeRecentFilterId,
): T[] {
  if (!Array.isArray(meetings)) return [];
  const valid = meetings.filter((item): item is T => Boolean(item) && typeof item === 'object');
  if (filter === 'all') return valid;
  return valid.filter((item) => categorizeHomeRecentStatus(item.status) === filter);
}

function sanitizeAgendaPrep(
  items: readonly HomeAgendaPrep[] | undefined,
  nowMs: number | undefined,
  allowedAgendaIds?: ReadonlySet<string>,
): Map<string, HomeAgendaPrep> {
  const out = new Map<string, HomeAgendaPrep>();
  const maxItems = allowedAgendaIds
    ? Math.min(MAX_HOME_UPCOMING_EVENTS, allowedAgendaIds.size)
    : MAX_HOME_UPCOMING_EVENTS;
  if (!Array.isArray(items) || items.length === 0 || maxItems <= 0) return out;
  for (const item of items) {
    if (out.size >= maxItems) break;
    if (!item || typeof item.agendaId !== 'string' || typeof item.previousMeetingId !== 'string') continue;
    const agendaId = item.agendaId.trim().toLowerCase();
    if (allowedAgendaIds && !allowedAgendaIds.has(agendaId)) continue;
    const previousMeetingId = item.previousMeetingId.trim().toLowerCase();
    if (!UUID_RE.test(agendaId) || !UUID_RE.test(previousMeetingId) || out.has(agendaId)) continue;
    const previousMeetingTitle =
      typeof item.previousMeetingTitle === 'string'
        ? cleanInlineText(item.previousMeetingTitle, MAX_PREP_TEXT_CHARS)
        : '';
    if (previousMeetingTitle === '') continue;
    const cleanedPrevDate =
      typeof item.previousMeetingDate === 'string'
        ? cleanInlineText(item.previousMeetingDate, MAX_DATE_STR_CHARS)
        : '';
    const previousMeetingDate = isValidStrictIsoDateOrTimestamp(cleanedPrevDate) ? cleanedPrevDate : '';
    const decisions: string[] = [];
    if (Array.isArray(item.decisions)) {
      for (const d of item.decisions) {
        if (decisions.length >= MAX_PREP_DECISIONS) break;
        if (typeof d !== 'string') continue;
        const cleaned = cleanInlineText(d, MAX_PREP_TEXT_CHARS);
        if (cleaned !== '') decisions.push(cleaned);
      }
    }
    const openActions: HomeAgendaPrepActionItem[] = [];
    if (Array.isArray(item.openActions)) {
      for (const a of item.openActions) {
        if (openActions.length >= MAX_PREP_ACTIONS) break;
        if (!a || typeof a.title !== 'string') continue;
        const title = cleanInlineText(a.title, MAX_PREP_TEXT_CHARS);
        if (title === '') continue;
        const cleanedDueDate = typeof a.dueDate === 'string' ? cleanInlineText(a.dueDate, MAX_DUE_DATE_CHARS) : '';
        const dueDate = isValidStrictIsoDateOrTimestamp(cleanedDueDate) ? cleanedDueDate : null;
        const overdue = resolvePrepActionOverdue(dueDate, a.overdue, nowMs);
        openActions.push({ title, dueDate, ...(overdue ? { overdue: true } : {}) });
      }
    }
    if (decisions.length === 0 && openActions.length === 0) continue;
    out.set(agendaId, {
      agendaId,
      previousMeetingId,
      previousMeetingTitle,
      previousMeetingDate,
      decisions,
      openActions,
    });
  }
  return out;
}

function sanitizeUpcomingEvents(
  events: readonly HomeUpcomingEvent[] | undefined,
  nowMs: number | undefined,
): HomeUpcomingEvent[] {
  if (!Array.isArray(events) || events.length === 0) return [];
  const hasNow = nowMs !== undefined && Number.isFinite(nowMs);
  const out: HomeUpcomingEvent[] = [];
  const seenIds = new Set<string>();
  for (const event of events) {
    if (out.length >= MAX_HOME_UPCOMING_EVENTS) break;
    if (!event || typeof event.id !== 'string') continue;
    const cleanedId = cleanInlineText(event.id, MAX_EVENT_ID_CHARS);
    if (cleanedId.length === 0) continue;
    const id = UUID_RE.test(cleanedId) ? cleanedId.toLowerCase() : cleanedId;
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    const cleanedTitle = typeof event.title === 'string' ? cleanInlineText(event.title, MAX_EVENT_TITLE_CHARS) : '';
    const title = cleanedTitle.length > 0 ? cleanedTitle : DEFAULT_UPCOMING_TITLE;
    const cleanedStartsAt =
      typeof event.startsAt === 'string' ? cleanInlineText(event.startsAt, MAX_DATE_STR_CHARS) : '';
    const startsAtMs = cleanedStartsAt !== '' ? parseStrictIsoTimestamp(cleanedStartsAt) : null;
    const startsAt = startsAtMs !== null ? cleanedStartsAt : '';
    const cleanedEndsAt = typeof event.endsAt === 'string' ? cleanInlineText(event.endsAt, MAX_DATE_STR_CHARS) : '';
    const endsAtMs = cleanedEndsAt !== '' ? parseStrictIsoTimestamp(cleanedEndsAt) : null;
    const endsAt = endsAtMs !== null ? cleanedEndsAt : '';
    const imminent = hasNow ? isImminentMs(startsAtMs, nowMs) : event.imminent === true;
    const countdown = hasNow
      ? formatUpcomingCountdownFromMs(startsAtMs, endsAtMs, nowMs)
      : sanitizeUpcomingCountdown(event.countdown);
    const cleanedJoinHost = typeof event.joinHost === 'string' ? cleanInlineText(event.joinHost, MAX_JOIN_HOST_CHARS) : '';
    out.push({
      id,
      title,
      startsAt,
      endsAt,
      joinHost: cleanedJoinHost.length > 0 ? cleanedJoinHost : null,
      ...(imminent ? { imminent: true } : {}),
      ...(countdown ? { countdown } : {}),
    });
  }
  return out;
}

function sanitizeRecentMeetings(meetings: readonly HomeRecentMeeting[] | undefined): HomeSanitizedRecentMeeting[] {
  if (!Array.isArray(meetings) || meetings.length === 0) return [];
  const out: HomeSanitizedRecentMeeting[] = [];
  const seen = new Set<string>();
  for (const item of meetings) {
    if (out.length >= MAX_HOME_RECENT_MEETINGS) break;
    if (!item || typeof item.meetingId !== 'string') continue;
    const meetingId = item.meetingId.trim().toLowerCase();
    if (!UUID_RE.test(meetingId) || seen.has(meetingId)) continue;
    seen.add(meetingId);
    const cleanedTitle = typeof item.title === 'string' ? cleanInlineText(item.title, MAX_EVENT_TITLE_CHARS) : '';
    const title = cleanedTitle.length > 0 ? cleanedTitle : DEFAULT_RECENT_TITLE;
    const recordedAtMs =
      typeof item.recordedAtMs === 'number' && Number.isFinite(item.recordedAtMs) && item.recordedAtMs > 0
        ? Math.floor(item.recordedAtMs)
        : 0;
    const lengthSeconds =
      typeof item.lengthSeconds === 'number' && Number.isFinite(item.lengthSeconds) && item.lengthSeconds >= 0
        ? Math.round(item.lengthSeconds)
        : 0;
    const status: HomeRecentMeetingStatus =
      typeof item.status === 'string' && VALID_HOME_RECENT_STATUSES.has(item.status)
        ? (item.status as HomeRecentMeetingStatus)
        : 'uploaded';
    out.push({ meetingId, title, recordedAtMs, lengthSeconds, status });
  }
  return out;
}

export function buildHomeViewState(spec: TraySpec, context: HomeViewContext = {}): HomeViewState {
  const statusLines: string[] = [];
  const primaryActions: HomeAction[] = [];
  const secondaryActions: HomeAction[] = [];
  let canRecord = false;

  if (Array.isArray(spec.items)) {
    for (const item of spec.items) {
      if (!item || typeof item !== 'object') continue;
      if (item.kind === 'status') {
        const label = cleanInlineText(item.label, MAX_STATUS_LINE_CHARS);
        if (label !== '') statusLines.push(label);
        continue;
      }
      if (item.kind !== 'action') continue;
      const label = cleanInlineText(item.label, MAX_ACTION_LABEL_CHARS);
      if (label === '') continue;
      if (item.id === 'record' && item.enabled) canRecord = true;
      const tone: HomeAction['tone'] = DANGER_ACTION_IDS.has(item.id)
        ? 'danger'
        : PRIMARY_ACTION_IDS.has(item.id)
          ? 'primary'
          : 'secondary';
      const action: HomeAction = { id: item.id, label, enabled: Boolean(item.enabled), tone };
      if (PRIMARY_ORDER.includes(item.id)) {
        primaryActions.push(action);
      } else {
        secondaryActions.push(action);
      }
    }
  }

  const isSignedOut = spec.icon === 'signed-out';
  const agendaEnabled = isSignedOut ? false : Boolean(context.agendaEnabled);
  const upcomingEvents = agendaEnabled ? sanitizeUpcomingEvents(context.upcomingEvents, context.nowMs) : [];
  if (agendaEnabled && upcomingEvents.length > 0 && Array.isArray(context.agendaPrep) && context.agendaPrep.length > 0) {
    const displayedAgendaIds = new Set<string>();
    for (const ev of upcomingEvents) {
      if (UUID_RE.test(ev.id)) displayedAgendaIds.add(ev.id);
    }
    if (displayedAgendaIds.size > 0) {
      const prepByAgendaId = sanitizeAgendaPrep(context.agendaPrep, context.nowMs, displayedAgendaIds);
      for (const ev of upcomingEvents) {
        const prep = prepByAgendaId.get(ev.id);
        if (prep) ev.prep = prep;
      }
    }
  }
  const recentMeetings = isSignedOut ? [] : sanitizeRecentMeetings(context.recentMeetings);
  const recentRefreshing = isSignedOut ? false : Boolean(context.recentRefreshing);

  return {
    icon: spec.icon,
    statusLines,
    primaryActions,
    secondaryActions,
    agendaEnabled,
    upcomingEvents,
    recentMeetings,
    recentRefreshing,
    canRecord,
    macPermissions: context.macPermissions ?? null,
  };
}
