// SPDX-License-Identifier: AGPL-3.0-only
import type { Dictionary } from '../../content/vi';

export type OrgPanelId = keyof Dictionary['agents']['panels'];

// Business flow sequence around the org chart: Ly -> Lan -> Team tasks -> Uy -> Minh -> Tuan -> loop.
export const ORG_FLOW_ORDER: readonly OrgPanelId[] = ['acc', 'lan', 'tasks', 'social', 'minh', 'tuan'];

export const ORG_FLOW_INTERVAL_MS = 4000;

export function nextOrgFlowStep(current: OrgPanelId): OrgPanelId {
  const index = ORG_FLOW_ORDER.indexOf(current);
  return ORG_FLOW_ORDER[(index + 1) % ORG_FLOW_ORDER.length] ?? 'acc';
}

export interface OrgAutoCycleState {
  inView: boolean;
  reducedMotion: boolean;
  isHovering: boolean;
  isFocused: boolean;
  userPinned: boolean;
}

export function shouldAutoCycleOrgFlow(state: OrgAutoCycleState): boolean {
  return state.inView && !state.reducedMotion && !state.isHovering && !state.isFocused && !state.userPinned;
}

export interface OrgConnectorHighlight {
  topTrunk: boolean;
  topLeftBar: boolean;
  topRightBar: boolean;
  topLeftDrop: boolean;
  topRightDrop: boolean;
  topPulse: 'none' | 'left' | 'right' | 'center';
  leftAgentLine: boolean;
  leftTravelDot: boolean;
  rightAgentLine: boolean;
  rightTravelDot: boolean;
  tasksLine: boolean;
  tasksPulse: boolean;
}

const BASE_HIGHLIGHT: OrgConnectorHighlight = {
  topTrunk: false,
  topLeftBar: false,
  topRightBar: false,
  topLeftDrop: false,
  topRightDrop: false,
  topPulse: 'none',
  leftAgentLine: false,
  leftTravelDot: false,
  rightAgentLine: false,
  rightTravelDot: false,
  tasksLine: false,
  tasksPulse: false,
};

export function getOrgConnectorHighlight(selected: OrgPanelId): OrgConnectorHighlight {
  switch (selected) {
    case 'acc':
      return { ...BASE_HIGHLIGHT, leftAgentLine: true, leftTravelDot: true };
    case 'lan':
      return { ...BASE_HIGHLIGHT, topTrunk: true, topLeftBar: true, topLeftDrop: true, topPulse: 'left' };
    case 'tasks':
      return { ...BASE_HIGHLIGHT, tasksLine: true, tasksPulse: true };
    case 'social':
      return { ...BASE_HIGHLIGHT, rightAgentLine: true, rightTravelDot: true };
    case 'minh':
      return { ...BASE_HIGHLIGHT, topTrunk: true, topRightBar: true, topRightDrop: true, topPulse: 'right' };
    case 'tuan':
      return {
        ...BASE_HIGHLIGHT,
        topTrunk: true,
        topLeftBar: true,
        topRightBar: true,
        topLeftDrop: true,
        topRightDrop: true,
        topPulse: 'center',
      };
  }
}
