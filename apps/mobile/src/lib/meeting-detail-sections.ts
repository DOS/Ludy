// SPDX-License-Identifier: AGPL-3.0-only
// Pure, Hermes-safe tab definitions and Post-Meeting Quick-Action Strip model for mobile MeetingDetailScreen (issue #11994, Slice 3).

export const MEETING_DETAIL_MOBILE_TABS = ['summary', 'transcript', 'followup', 'settings'] as const;

export type MeetingDetailMobileTab = (typeof MEETING_DETAIL_MOBILE_TABS)[number];

export const MOBILE_POST_STRIP_ACTION_KINDS = [
  'followup-email',
  'chat-recap',
  'copy-minutes',
  'next-meeting',
  'minutes-link',
] as const;

export type MobilePostStripActionKind = (typeof MOBILE_POST_STRIP_ACTION_KINDS)[number];

export type MeetingDetailMobileTabLabelKey =
  | 'meetings.detail.tabs.summary'
  | 'meetings.detail.tabs.transcript'
  | 'meetings.detail.tabs.followup'
  | 'meetings.detail.tabs.settings';

export type MobilePostStripActionLabelKey =
  | 'meetings.detail.postStrip.action.followupEmail'
  | 'meetings.detail.postStrip.action.chatRecap'
  | 'meetings.detail.postStrip.action.copyMinutes'
  | 'meetings.detail.postStrip.action.nextMeeting'
  | 'meetings.detail.postStrip.action.minutesLink';

export type MobilePostStripActionA11yKey =
  | 'meetings.detail.postStrip.action.followupEmailA11y'
  | 'meetings.detail.postStrip.action.chatRecapA11y'
  | 'meetings.detail.postStrip.action.copyMinutesA11y'
  | 'meetings.detail.postStrip.action.nextMeetingA11y'
  | 'meetings.detail.postStrip.action.minutesLinkA11y';

export interface MobilePostStripInput {
  isPublished: boolean;
  openActionCount: number;
  cleanActionCount: number;
  canFollowupEmail: boolean;
  canChatRecap: boolean;
  canCopyMinutes: boolean;
  canJumpNextMeeting: boolean;
  canJumpMinutesLink: boolean;
}

export interface MobilePostStripAction {
  kind: MobilePostStripActionKind;
  labelKey: MobilePostStripActionLabelKey;
  a11yKey: MobilePostStripActionA11yKey;
}

export interface MobilePostStripModel {
  visible: boolean;
  statusKind: 'published' | 'draft';
  openActionCount: number;
  cleanActionCount: number;
  actions: readonly MobilePostStripAction[];
}

export type MobileMeetingRole = 'owner' | 'admin' | 'member' | 'viewer';

export interface MobilePostStripJumpFlagsInput {
  hasResults: boolean;
  hasPublishedMinutes: boolean;
  resultsRestricted: boolean;
  accessRevoked: boolean;
  isModuleDisabled?: boolean;
  isNotFound?: boolean;
  isAuthError?: boolean;
  isRecorder: boolean;
  effectiveIsRecorder: boolean;
  role: MobileMeetingRole;
}

export interface MobilePostStripJumpFlags {
  canJumpNextMeeting: boolean;
  canJumpMinutesLink: boolean;
}

export function resolveMobilePostStripJumpFlags(
  input: MobilePostStripJumpFlagsInput,
): MobilePostStripJumpFlags {
  const canBaseJump =
    input.hasResults &&
    input.hasPublishedMinutes &&
    !input.resultsRestricted &&
    !input.accessRevoked &&
    !input.isModuleDisabled &&
    !input.isNotFound &&
    !input.isAuthError &&
    input.role !== 'viewer';

  return {
    canJumpNextMeeting: canBaseJump && input.effectiveIsRecorder,
    // Recorder-only quick-action jump guarantees MinutesLinkCard renders even when zero links
    // exist yet (viewers and non-recorder members cannot manage links; non-recorder owners/admins
    // only see MinutesLinkCard when existing links are present and can access it in Follow-up).
    canJumpMinutesLink: canBaseJump && input.isRecorder,
  };
}

export function resolveInitialMobileMeetingTab(
  initialSegmentId: string | null | undefined,
): MeetingDetailMobileTab {
  if (typeof initialSegmentId === 'string' && initialSegmentId.trim().length > 0) {
    return 'transcript';
  }
  return 'summary';
}

export function meetingDetailMobileTabLabelKey(
  tab: MeetingDetailMobileTab,
): MeetingDetailMobileTabLabelKey {
  switch (tab) {
    case 'summary':
      return 'meetings.detail.tabs.summary';
    case 'transcript':
      return 'meetings.detail.tabs.transcript';
    case 'followup':
      return 'meetings.detail.tabs.followup';
    case 'settings':
      return 'meetings.detail.tabs.settings';
  }
}

function normalizeCount(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.floor(value);
}

export function buildMobilePostStripModel(input: MobilePostStripInput): MobilePostStripModel {
  const openActionCount = normalizeCount(input.openActionCount);
  const cleanActionCount = normalizeCount(input.cleanActionCount);
  const actions: MobilePostStripAction[] = [];

  if (input.canFollowupEmail) {
    actions.push({
      kind: 'followup-email',
      labelKey: 'meetings.detail.postStrip.action.followupEmail',
      a11yKey: 'meetings.detail.postStrip.action.followupEmailA11y',
    });
  }
  if (input.canChatRecap) {
    actions.push({
      kind: 'chat-recap',
      labelKey: 'meetings.detail.postStrip.action.chatRecap',
      a11yKey: 'meetings.detail.postStrip.action.chatRecapA11y',
    });
  }
  if (input.canCopyMinutes) {
    actions.push({
      kind: 'copy-minutes',
      labelKey: 'meetings.detail.postStrip.action.copyMinutes',
      a11yKey: 'meetings.detail.postStrip.action.copyMinutesA11y',
    });
  }
  if (input.canJumpNextMeeting) {
    actions.push({
      kind: 'next-meeting',
      labelKey: 'meetings.detail.postStrip.action.nextMeeting',
      a11yKey: 'meetings.detail.postStrip.action.nextMeetingA11y',
    });
  }
  if (input.canJumpMinutesLink) {
    actions.push({
      kind: 'minutes-link',
      labelKey: 'meetings.detail.postStrip.action.minutesLink',
      a11yKey: 'meetings.detail.postStrip.action.minutesLinkA11y',
    });
  }

  return {
    visible:
      input.isPublished ||
      openActionCount > 0 ||
      cleanActionCount > 0 ||
      actions.length > 0,
    statusKind: input.isPublished ? 'published' : 'draft',
    openActionCount,
    cleanActionCount,
    actions,
  };
}
