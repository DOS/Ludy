// SPDX-License-Identifier: AGPL-3.0-only
// Pure view-state projection from TraySpec for the Ludy Desktop Home window (ludy-desktop://ui/home.html, #8280/#8420/#8536).
import type { TrayIcon, TrayItemId, TraySpec } from '../../tray-model.ts';
import type { MacMicAccessStatus } from '../macos.ts';

export type { MacMicAccessStatus };

export const MAX_HOME_UPCOMING_EVENTS = 5;
export const MAX_HOME_RECENT_MEETINGS = 5;
const MAX_EVENT_TITLE_CHARS = 160;
const MAX_PREP_DECISIONS = 3;
const MAX_PREP_ACTIONS = 3;
const MAX_PREP_TEXT_CHARS = 140;
const DEFAULT_UPCOMING_TITLE = 'Sự kiện lịch';
const DEFAULT_RECENT_TITLE = 'Cuộc họp';
const IMMINENT_BEFORE_MS = 5 * 60 * 1000;
const IMMINENT_AFTER_MS = 2 * 60 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

/**
 * Formats a Pre-Meeting Prep card into clean Vietnamese plain text for 1-click clipboard copy (#9855).
 * Marks overdue open actions using Vietnam time (UTC+7).
 */
export function formatHomePrepForCopy(
  prep: HomeAgendaPrep,
  nowMs: number | undefined = undefined,
): string {
  const title = prep.previousMeetingTitle.trim() || DEFAULT_RECENT_TITLE;
  const prevDate = formatVietnamDisplayDate(prep.previousMeetingDate);
  const sections: string[] = [prevDate ? `Chuẩn bị họp: ${title} (${prevDate})` : `Chuẩn bị họp: ${title}`];

  const actionLines: string[] = [];
  for (const action of prep.openActions.slice(0, MAX_PREP_ACTIONS)) {
    const actionTitle = action.title.trim();
    if (!actionTitle) continue;
    const dueLabel = action.dueDate ? formatVietnamDisplayDate(action.dueDate) : '';
    const overdue =
      action.overdue === true ||
      (action.overdue !== false && isPrepActionOverdue(action.dueDate, nowMs));
    const metaParts: string[] = [];
    if (dueLabel) metaParts.push(`Hạn ${dueLabel}`);
    if (overdue) metaParts.push('Quá hạn');
    actionLines.push(metaParts.length > 0 ? `- ${actionTitle} (${metaParts.join(', ')})` : `- ${actionTitle}`);
  }
  if (actionLines.length > 0) {
    sections.push(`Việc còn dở:\n${actionLines.join('\n')}`);
  }

  const decisionLines = prep.decisions
    .slice(0, MAX_PREP_DECISIONS)
    .map((d) => d.trim())
    .filter((d) => d !== '')
    .map((d) => `- ${d}`);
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

/** Re-evaluates countdown and imminent flags for upcoming events at a given timestamp without IPC (#9855). */
export function recomputeUpcomingEventCountdowns(
  events: readonly HomeUpcomingEvent[],
  nowMs: number,
): HomeUpcomingEvent[] {
  return events.map((event) => {
    const imminent = isImminent(event.startsAt, nowMs);
    const countdown = formatUpcomingCountdown(event.startsAt, event.endsAt, nowMs);
    const next: HomeUpcomingEvent = {
      id: event.id,
      title: event.title,
      startsAt: event.startsAt,
      endsAt: event.endsAt,
      joinHost: event.joinHost,
      ...(imminent ? { imminent: true } : {}),
      ...(countdown ? { countdown } : {}),
      ...(event.prep ? { prep: event.prep } : {}),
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
  const label = typeof raw.label === 'string' ? raw.label.trim().slice(0, 64) : '';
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
): Map<string, HomeAgendaPrep> {
  const out = new Map<string, HomeAgendaPrep>();
  if (!items || items.length === 0) return out;
  for (const item of items) {
    if (out.size >= MAX_HOME_UPCOMING_EVENTS) break;
    if (!item || typeof item.agendaId !== 'string' || typeof item.previousMeetingId !== 'string') continue;
    const agendaId = item.agendaId.trim().toLowerCase();
    const previousMeetingId = item.previousMeetingId.trim().toLowerCase();
    if (!UUID_RE.test(agendaId) || !UUID_RE.test(previousMeetingId) || out.has(agendaId)) continue;
    const previousMeetingTitle =
      typeof item.previousMeetingTitle === 'string'
        ? [...item.previousMeetingTitle.trim()].slice(0, MAX_PREP_TEXT_CHARS).join('').trim()
        : '';
    if (previousMeetingTitle === '') continue;
    const previousMeetingDate =
      typeof item.previousMeetingDate === 'string' && !Number.isNaN(Date.parse(item.previousMeetingDate))
        ? item.previousMeetingDate
        : '';
    const decisions = (Array.isArray(item.decisions) ? item.decisions : [])
      .filter((d): d is string => typeof d === 'string')
      .map((d) => [...d.trim()].slice(0, MAX_PREP_TEXT_CHARS).join('').trim())
      .filter((d) => d !== '')
      .slice(0, MAX_PREP_DECISIONS);
    const openActions = (Array.isArray(item.openActions) ? item.openActions : [])
      .flatMap((a) => {
        if (!a || typeof a.title !== 'string') return [];
        const title = [...a.title.trim()].slice(0, MAX_PREP_TEXT_CHARS).join('').trim();
        if (title === '') return [];
        const dueDate = typeof a.dueDate === 'string' && a.dueDate.trim() !== '' ? a.dueDate.trim().slice(0, 32) : null;
        const overdue = nowMs !== undefined ? isPrepActionOverdue(dueDate, nowMs) : a.overdue === true;
        return [{ title, dueDate, ...(overdue ? { overdue: true } : {}) }];
      })
      .slice(0, MAX_PREP_ACTIONS);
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
  prepByAgendaId: ReadonlyMap<string, HomeAgendaPrep>,
): HomeUpcomingEvent[] {
  if (!events || events.length === 0) return [];
  const out: HomeUpcomingEvent[] = [];
  for (const event of events) {
    if (out.length >= MAX_HOME_UPCOMING_EVENTS) break;
    if (!event || typeof event.id !== 'string' || event.id.length === 0) continue;
    const trimmedTitle = typeof event.title === 'string' ? event.title.trim() : '';
    const title = trimmedTitle.length > 0 ? trimmedTitle.slice(0, MAX_EVENT_TITLE_CHARS) : DEFAULT_UPCOMING_TITLE;
    const startsAt = typeof event.startsAt === 'string' ? event.startsAt : '';
    const endsAt = typeof event.endsAt === 'string' ? event.endsAt : '';
    const imminent = event.imminent === true || isImminent(startsAt, nowMs);
    const countdown =
      nowMs !== undefined
        ? formatUpcomingCountdown(startsAt, endsAt, nowMs)
        : sanitizeUpcomingCountdown(event.countdown);
    const prep = prepByAgendaId.get(event.id.trim().toLowerCase());
    out.push({
      id: event.id,
      title,
      startsAt,
      endsAt,
      joinHost: typeof event.joinHost === 'string' && event.joinHost.trim().length > 0 ? event.joinHost.trim() : null,
      ...(imminent ? { imminent: true } : {}),
      ...(countdown ? { countdown } : {}),
      ...(prep ? { prep } : {}),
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
    const trimmedTitle = typeof item.title === 'string' ? item.title.trim() : '';
    const title = trimmedTitle.length > 0 ? trimmedTitle.slice(0, MAX_EVENT_TITLE_CHARS) : DEFAULT_RECENT_TITLE;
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
  const prepByAgendaId = agendaEnabled
    ? sanitizeAgendaPrep(context.agendaPrep, context.nowMs)
    : new Map<string, HomeAgendaPrep>();
  const upcomingEvents = agendaEnabled ? sanitizeUpcomingEvents(context.upcomingEvents, context.nowMs, prepByAgendaId) : [];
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
