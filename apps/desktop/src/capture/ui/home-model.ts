// SPDX-License-Identifier: AGPL-3.0-only
// Pure view-state projection from TraySpec for the Ludy Desktop Home window (ludy-desktop://ui/home.html, #8280/#8420/#8536).
import type { TrayIcon, TrayItemId, TraySpec } from '../../tray-model.ts';
import type { MacMicAccessStatus } from '../macos.ts';

export type { MacMicAccessStatus };

export const MAX_HOME_UPCOMING_EVENTS = 5;
export const MAX_HOME_RECENT_MEETINGS = 5;
const MAX_EVENT_TITLE_CHARS = 160;
const DEFAULT_UPCOMING_TITLE = 'Sự kiện lịch';
const DEFAULT_RECENT_TITLE = 'Cuộc họp';
const IMMINENT_BEFORE_MS = 5 * 60 * 1000;
const IMMINENT_AFTER_MS = 2 * 60 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface HomeAction {
  id: TrayItemId;
  label: string;
  enabled: boolean;
  tone: 'primary' | 'danger' | 'secondary';
}

export interface HomeUpcomingEvent {
  id: string;
  title: string;
  startsAt: string;
  endsAt: string;
  joinHost: string | null;
  imminent?: boolean | undefined;
}

export interface HomeRecentMeeting {
  meetingId: string;
  title: string;
  recordedAtMs: number;
  lengthSeconds: number;
}

export interface HomeMacPermissions {
  microphone: MacMicAccessStatus;
  coreAudioSupported: boolean;
  helperInstalled: boolean;
}

export interface HomeViewContext {
  agendaEnabled?: boolean | undefined;
  upcomingEvents?: readonly HomeUpcomingEvent[] | undefined;
  recentMeetings?: readonly HomeRecentMeeting[] | undefined;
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
  recentMeetings: HomeRecentMeeting[];
  canRecord: boolean;
  macPermissions: HomeMacPermissions | null;
}

const PRIMARY_ACTION_IDS: ReadonlySet<TrayItemId> = new Set([
  'sign-in',
  'record',
  'reconnect-capture',
  'reconnect-d3',
  'restart',
]);

const DANGER_ACTION_IDS: ReadonlySet<TrayItemId> = new Set([
  'stop-record',
  'delete-recordings',
]);

const PRIMARY_ORDER: readonly TrayItemId[] = [
  'stop-record',
  'record',
  'sign-in',
  'cancel-sign-in',
  'reconnect-capture',
  'reconnect-d3',
  'retry-recordings',
  'restart',
];

function isImminent(startsAt: string, nowMs: number | undefined): boolean {
  if (nowMs === undefined || !Number.isFinite(nowMs) || startsAt.length === 0) return false;
  const startsAtMs = Date.parse(startsAt);
  if (Number.isNaN(startsAtMs)) return false;
  const deltaMs = startsAtMs - nowMs;
  return deltaMs <= IMMINENT_BEFORE_MS && deltaMs >= -IMMINENT_AFTER_MS;
}

function sanitizeUpcomingEvents(
  events: readonly HomeUpcomingEvent[] | undefined,
  nowMs: number | undefined,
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
    out.push({
      id: event.id,
      title,
      startsAt,
      endsAt,
      joinHost: typeof event.joinHost === 'string' && event.joinHost.trim().length > 0 ? event.joinHost.trim() : null,
      ...(imminent ? { imminent: true } : {}),
    });
  }
  return out;
}

function sanitizeRecentMeetings(meetings: readonly HomeRecentMeeting[] | undefined): HomeRecentMeeting[] {
  if (!meetings || meetings.length === 0) return [];
  const out: HomeRecentMeeting[] = [];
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
    out.push({ meetingId, title, recordedAtMs, lengthSeconds });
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
  const recentMeetings = spec.icon === 'signed-out' ? [] : sanitizeRecentMeetings(context.recentMeetings);

  return {
    icon: spec.icon,
    statusLines,
    primaryActions,
    secondaryActions,
    agendaEnabled,
    upcomingEvents,
    recentMeetings,
    canRecord,
    macPermissions: context.macPermissions ?? null,
  };
}
