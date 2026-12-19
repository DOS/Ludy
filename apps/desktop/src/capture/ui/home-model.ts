// SPDX-License-Identifier: AGPL-3.0-only
// Pure view-state projection from TraySpec for the Ludy Desktop Home window (ludy-desktop://ui/home.html, #8280/#8420/#8536).
import type { TrayIcon, TrayItemId, TraySpec } from '../../tray-model.ts';
import type { MacMicAccessStatus } from '../macos.ts';

export type { MacMicAccessStatus };

export const MAX_HOME_UPCOMING_EVENTS = 5;
export const MAX_HOME_RECENT_MEETINGS = 5;
const MAX_EVENT_TITLE_CHARS = 160;
const MAX_JOIN_HOST_CHARS = 100;
const MAX_COUNTDOWN_LABEL_CHARS = 64;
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
const CONTROL_WHITESPACE_RE = /[\t\n\r\v\f\u0085]+/g;
const CONTROL_AND_BIDI_RE = /[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]+/gu;

/**
 * Strips C0/C1 control characters and Unicode bidi override/isolate controls, collapses whitespace
 * to single ASCII spaces, and truncates safely by Unicode code points without splitting UTF-16
 * surrogate pairs or leaving lone surrogates (#10178).
 */
export function cleanInlineText(raw: string, max: number): string {
  if (typeof raw !== 'string' || !Number.isFinite(max) || max <= 0) return '';
  const limit = Math.floor(max);
  if (limit <= 0) return '';
  const collapsed = raw
    .toWellFormed()
    .replace(CONTROL_WHITESPACE_RE, ' ')
    .replace(CONTROL_AND_BIDI_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (collapsed.length === 0) return '';
  const bounded = collapsed.length > limit * 2 ? collapsed.slice(0, limit * 2) : collapsed;
  return Array.from(bounded).slice(0, limit).join('').toWellFormed().trim();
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

/** Reports whether a prep action due date is strictly before today's date in Vietnam time (UTC+7, #9717). */
export function isPrepActionOverdue(dueDate: string | null | undefined, nowMs: number | undefined): boolean {
  if (!dueDate || nowMs === undefined || !Number.isFinite(nowMs)) return false;
  const todayKey = vietnamDateKey(nowMs);
  if (!todayKey) return false;
  const trimmed = dueDate.trim();
  if (!trimmed) return false;

  const ymd = ISO_DATE_ONLY_RE.exec(trimmed);
  if (ymd) {
    const year = Number(ymd[1]);
    const month = Number(ymd[2]);
    const day = Number(ymd[3]);
    const probe = new Date(Date.UTC(year, month - 1, day));
    if (
      probe.getUTCFullYear() !== year ||
      probe.getUTCMonth() !== month - 1 ||
      probe.getUTCDate() !== day
    ) {
      return false;
    }
    return trimmed < todayKey;
  }

  const parsedMs = Date.parse(trimmed);
  if (Number.isNaN(parsedMs)) return false;
  const dueKey = vietnamDateKey(parsedMs);
  return dueKey !== null && dueKey < todayKey;
}

/** Formats compact Vietnamese summary counts (e.g. "2 việc · 1 quyết định") for a collapsed prep card header (#9717). */
export function formatPrepSummaryCounts(prep: Pick<HomeAgendaPrep, 'openActions' | 'decisions'>): string {
  const actionCount = Math.min(prep.openActions.length, MAX_PREP_ACTIONS);
  const decisionCount = Math.min(prep.decisions.length, MAX_PREP_DECISIONS);
  const parts: string[] = [];
  if (actionCount > 0) parts.push(`${actionCount} việc`);
  if (decisionCount > 0) parts.push(`${decisionCount} quyết định`);
  return parts.join(' · ');
}

function formatVietnamDisplayDate(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const ymd = ISO_DATE_ONLY_RE.exec(trimmed);
  if (ymd) {
    const year = Number(ymd[1]);
    const month = Number(ymd[2]);
    const day = Number(ymd[3]);
    const probe = new Date(Date.UTC(year, month - 1, day));
    if (
      probe.getUTCFullYear() === year &&
      probe.getUTCMonth() === month - 1 &&
      probe.getUTCDate() === day
    ) {
      return `${ymd[3]}/${ymd[2]}/${ymd[1]}`;
    }
    return '';
  }
  const parsedMs = Date.parse(trimmed);
  if (Number.isNaN(parsedMs)) return '';
  const vnKey = vietnamDateKey(parsedMs);
  if (!vnKey) return '';
  const [y, m, d] = vnKey.split('-');
  return `${d}/${m}/${y}`;
}

// Preserves caller-provided overdue when dueDate is missing/empty or nowMs is non-finite (#10178).
function resolvePrepActionOverdue(
  dueDate: string | null | undefined,
  existingOverdue: boolean | undefined,
  nowMs: number | undefined,
): boolean {
  const hasDueDate = typeof dueDate === 'string' && dueDate.trim() !== '';
  if (nowMs !== undefined && Number.isFinite(nowMs) && hasDueDate) {
    return isPrepActionOverdue(dueDate, nowMs);
  }
  return existingOverdue === true;
}

function recomputePrepOverdue(prep: HomeAgendaPrep, nowMs: number): HomeAgendaPrep {
  if (!Number.isFinite(nowMs) || prep.openActions.length === 0) return prep;
  let nextActions: HomeAgendaPrepActionItem[] | null = null;
  for (let i = 0; i < prep.openActions.length; i += 1) {
    const action = prep.openActions[i]!;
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
 * Formats a Pre-Meeting Prep card into clean Vietnamese plain text for 1-click clipboard copy (#9855).
 * Marks overdue open actions using Vietnam time (UTC+7).
 */
export function formatHomePrepForCopy(
  prep: HomeAgendaPrep,
  nowMs: number | undefined = undefined,
): string {
  const title = cleanInlineText(prep.previousMeetingTitle, MAX_PREP_TEXT_CHARS) || DEFAULT_RECENT_TITLE;
  const cleanedPrevDate =
    typeof prep.previousMeetingDate === 'string'
      ? cleanInlineText(prep.previousMeetingDate, MAX_DATE_STR_CHARS)
      : '';
  const prevDate = cleanedPrevDate ? formatVietnamDisplayDate(cleanedPrevDate) : '';
  const sections: string[] = [prevDate ? `Chuẩn bị họp: ${title} (${prevDate})` : `Chuẩn bị họp: ${title}`];

  const actionLines: string[] = [];
  for (const action of prep.openActions) {
    if (actionLines.length >= MAX_PREP_ACTIONS) break;
    const actionTitle = cleanInlineText(action.title, MAX_PREP_TEXT_CHARS);
    if (!actionTitle) continue;
    const cleanedDueDate = typeof action.dueDate === 'string' ? cleanInlineText(action.dueDate, MAX_DUE_DATE_CHARS) : '';
    const dueLabel = cleanedDueDate ? formatVietnamDisplayDate(cleanedDueDate) : '';
    const overdue = resolvePrepActionOverdue(cleanedDueDate || null, action.overdue, nowMs);
    const metaParts: string[] = [];
    if (dueLabel) metaParts.push(`Hạn ${dueLabel}`);
    if (overdue) metaParts.push('Quá hạn');
    actionLines.push(metaParts.length > 0 ? `- ${actionTitle} (${metaParts.join(', ')})` : `- ${actionTitle}`);
  }
  if (actionLines.length > 0) {
    sections.push(`Việc còn dở:\n${actionLines.join('\n')}`);
  }

  const decisionLines: string[] = [];
  for (const d of prep.decisions) {
    if (decisionLines.length >= MAX_PREP_DECISIONS) break;
    const cleaned = cleanInlineText(d, MAX_PREP_TEXT_CHARS);
    if (cleaned !== '') decisionLines.push(`- ${cleaned}`);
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
  return events.map((event) => {
    const imminent = isImminent(event.startsAt, nowMs);
    const countdown = formatUpcomingCountdown(event.startsAt, event.endsAt, nowMs);
    const prep = event.prep ? recomputePrepOverdue(event.prep, nowMs) : undefined;
    const next: HomeUpcomingEvent = {
      id: event.id,
      title: event.title,
      startsAt: event.startsAt,
      endsAt: event.endsAt,
      joinHost: event.joinHost,
      ...(imminent ? { imminent: true } : {}),
      ...(countdown ? { countdown } : {}),
      ...(prep ? { prep } : {}),
    };
    return next;
  });
}

function isImminent(startsAt: string, nowMs: number | undefined): boolean {
  if (nowMs === undefined || !Number.isFinite(nowMs) || startsAt.length === 0) return false;
  const startsAtMs = Date.parse(startsAt);
  if (Number.isNaN(startsAtMs)) return false;
  const deltaMs = startsAtMs - nowMs;
  return deltaMs <= IMMINENT_BEFORE_MS && deltaMs >= -IMMINENT_AFTER_MS;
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
  if (nowMs === undefined || !Number.isFinite(nowMs) || startsAt.length === 0) return null;
  const startsAtMs = Date.parse(startsAt);
  if (Number.isNaN(startsAtMs)) return null;
  const endsAtMs = endsAt.length > 0 ? Date.parse(endsAt) : Number.NaN;
  const hasValidEnd = !Number.isNaN(endsAtMs) && endsAtMs > startsAtMs;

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
    all: meetings.length,
    ready: 0,
    processing: 0,
    error: 0,
  };
  for (const item of meetings) {
    const bucket = categorizeHomeRecentStatus(item.status);
    counts[bucket] += 1;
  }
  return counts;
}

/** Filters recent meetings by the selected Home triage status filter. */
export function filterHomeRecentMeetings<T extends Pick<HomeRecentMeeting, 'status'>>(
  meetings: readonly T[],
  filter: HomeRecentFilterId,
): T[] {
  if (filter === 'all') return [...meetings];
  return meetings.filter((item) => categorizeHomeRecentStatus(item.status) === filter);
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
  if (!items || items.length === 0 || maxItems <= 0) return out;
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
    const previousMeetingDate =
      cleanedPrevDate !== '' && !Number.isNaN(Date.parse(cleanedPrevDate))
        ? cleanedPrevDate
        : '';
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
        const dueDate = cleanedDueDate !== '' ? cleanedDueDate : null;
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
  if (!events || events.length === 0) return [];
  const hasNow = nowMs !== undefined && Number.isFinite(nowMs);
  const out: HomeUpcomingEvent[] = [];
  const seenIds = new Set<string>();
  for (const event of events) {
    if (out.length >= MAX_HOME_UPCOMING_EVENTS) break;
    if (!event || typeof event.id !== 'string') continue;
    const id = event.id.trim();
    if (id.length === 0) continue;
    const dedupeKey = UUID_RE.test(id) ? id.toLowerCase() : id;
    if (seenIds.has(dedupeKey)) continue;
    seenIds.add(dedupeKey);
    const cleanedTitle = typeof event.title === 'string' ? cleanInlineText(event.title, MAX_EVENT_TITLE_CHARS) : '';
    const title = cleanedTitle.length > 0 ? cleanedTitle : DEFAULT_UPCOMING_TITLE;
    const startsAt = typeof event.startsAt === 'string' ? event.startsAt : '';
    const endsAt = typeof event.endsAt === 'string' ? event.endsAt : '';
    const imminent = hasNow ? isImminent(startsAt, nowMs) : event.imminent === true;
    const countdown = hasNow
      ? formatUpcomingCountdown(startsAt, endsAt, nowMs)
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
  if (!meetings || meetings.length === 0) return [];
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

  for (const item of spec.items) {
    if (item.kind === 'status') {
      statusLines.push(item.label);
      continue;
    }
    if (item.kind !== 'action') continue;
    if (item.id === 'record' && item.enabled) canRecord = true;
    const tone: HomeAction['tone'] = DANGER_ACTION_IDS.has(item.id)
      ? 'danger'
      : PRIMARY_ACTION_IDS.has(item.id)
        ? 'primary'
        : 'secondary';
    const action: HomeAction = { id: item.id, label: item.label, enabled: item.enabled, tone };
    if (PRIMARY_ORDER.includes(item.id)) {
      primaryActions.push(action);
    } else {
      secondaryActions.push(action);
    }
  }

  const agendaEnabled = Boolean(context.agendaEnabled);
  const upcomingEvents = agendaEnabled ? sanitizeUpcomingEvents(context.upcomingEvents, context.nowMs) : [];
  if (agendaEnabled && upcomingEvents.length > 0 && context.agendaPrep && context.agendaPrep.length > 0) {
    const displayedAgendaIds = new Set<string>();
    for (const ev of upcomingEvents) {
      const lower = ev.id.toLowerCase();
      if (UUID_RE.test(lower)) displayedAgendaIds.add(lower);
    }
    if (displayedAgendaIds.size > 0) {
      const prepByAgendaId = sanitizeAgendaPrep(context.agendaPrep, context.nowMs, displayedAgendaIds);
      for (const ev of upcomingEvents) {
        const prep = prepByAgendaId.get(ev.id.toLowerCase());
        if (prep) ev.prep = prep;
      }
    }
  }
  const recentMeetings = spec.icon === 'signed-out' ? [] : sanitizeRecentMeetings(context.recentMeetings);
  const recentRefreshing = spec.icon === 'signed-out' ? false : Boolean(context.recentRefreshing);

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
