// SPDX-License-Identifier: AGPL-3.0-only
// Pure view-state projection from TraySpec for the Ludy Desktop Home window (ludy-desktop://ui/home.html, #8280).
import type { TrayIcon, TrayItemId, TraySpec } from '../../tray-model.ts';

export interface HomeAction {
  id: TrayItemId;
  label: string;
  enabled: boolean;
  tone: 'primary' | 'danger' | 'secondary';
}

export interface HomeViewState {
  icon: TrayIcon;
  statusLines: string[];
  primaryActions: HomeAction[];
  secondaryActions: HomeAction[];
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

export function buildHomeViewState(spec: TraySpec): HomeViewState {
  const statusLines: string[] = [];
  const primaryActions: HomeAction[] = [];
  const secondaryActions: HomeAction[] = [];

  for (const item of spec.items) {
    if (item.kind === 'status') {
      statusLines.push(item.label);
      continue;
    }
    if (item.kind !== 'action') continue;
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

  return {
    icon: spec.icon,
    statusLines,
    primaryActions,
    secondaryActions,
  };
}
