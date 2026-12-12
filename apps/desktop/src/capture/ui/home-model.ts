// SPDX-License-Identifier: AGPL-3.0-only
// Pure view-state projection from TraySpec for the Ludy Desktop Home window (ludy-desktop://ui/home.html, #8280/#8420).
import type { TrayIcon, TrayItemId, TraySpec } from '../../tray-model.ts';
import type { MacMicAccessStatus } from '../macos.ts';

export type { MacMicAccessStatus };

export const MAX_HOME_UPCOMING_EVENTS = 5;
const MAX_EVENT_TITLE_CHARS = 160;
const DEFAULT_UPCOMING_TITLE = 'Sự kiện lịch';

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
}

export interface HomeMacPermissions {
  microphone: MacMicAccessStatus;
  coreAudioSupported: boolean;
  helperInstalled: boolean;
}

export interface HomeViewContext {
  agendaEnabled?: boolean;
  upcomingEvents?: readonly HomeUpcomingEvent[];
  macPermissions?: HomeMacPermissions | null;
}

export interface HomeViewState {
  icon: TrayIcon;
  statusLines: string[];
  primaryActions: HomeAction[];
  secondaryActions: HomeAction[];
  agendaEnabled: boolean;
  upcomingEvents: HomeUpcomingEvent[];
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

function sanitizeUpcomingEvents(events: readonly HomeUpcomingEvent[] | undefined): HomeUpcomingEvent[] {
  if (!events || events.length === 0) return [];
  const out: HomeUpcomingEvent[] = [];
  for (const event of events) {
    if (out.length >= MAX_HOME_UPCOMING_EVENTS) break;
    if (typeof event.id !== 'string' || event.id.length === 0) continue;
    const trimmedTitle = typeof event.title === 'string' ? event.title.trim() : '';
    const title = trimmedTitle.length > 0 ? trimmedTitle.slice(0, MAX_EVENT_TITLE_CHARS) : DEFAULT_UPCOMING_TITLE;
    out.push({
      id: event.id,
      title,
      startsAt: typeof event.startsAt === 'string' ? event.startsAt : '',
      endsAt: typeof event.endsAt === 'string' ? event.endsAt : '',
      joinHost: typeof event.joinHost === 'string' && event.joinHost.trim().length > 0 ? event.joinHost.trim() : null,
    });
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
  const upcomingEvents = agendaEnabled ? sanitizeUpcomingEvents(context.upcomingEvents) : [];

  return {
    icon: spec.icon,
    statusLines,
    primaryActions,
    secondaryActions,
    agendaEnabled,
    upcomingEvents,
    canRecord,
    macPermissions: context.macPermissions ?? null,
  };
}
