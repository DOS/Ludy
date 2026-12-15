// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic readiness scoring and 3-group navigation helpers for /$slug/sign/settings
// (Slice 93, #8994). Zero network calls, 100% AI-off.

export type SignSettingsTabKind =
  | 'branding'
  | 'reminders'
  | 'profiles'
  | 'deposit'
  | 'playbook'
  | 'api-keys'
  | 'ca'
  | 'webhooks';

export type SignSettingsNavGroupId = 'identity' | 'workflow' | 'compliance';

export interface SignSettingsNavItem {
  readonly id: string;
  readonly kind: SignSettingsTabKind;
  readonly label: string;
}

export interface SignSettingsNavGroup {
  readonly id: SignSettingsNavGroupId;
  readonly items: readonly SignSettingsNavItem[];
}

export type SignSettingsReadinessItemId =
  | 'signature'
  | 'stamp'
  | 'branding'
  | 'guardrails'
  | 'automation';

export interface SignSettingsReadinessItem {
  readonly id: SignSettingsReadinessItemId;
  readonly done: boolean;
  readonly targetTabKind: SignSettingsTabKind;
  readonly targetTabId: string;
  readonly accessible: boolean;
}

export interface SignSettingsReadinessInput {
  readonly hasPersonalSignature: boolean;
  readonly activeOrgStampCount: number;
  readonly brandingConfigured: boolean;
  readonly hasDepositProfile: boolean;
  readonly activePlaybookRuleCount: number;
  readonly reminderSettingsConfigured: boolean;
  readonly activeWebhookCount: number;
  readonly activeApiKeyCount: number;
  /** Tab kinds currently accessible to the active member (e.g. viewers do not see profiles/deposit). */
  readonly availableTabKinds?: readonly SignSettingsTabKind[] | undefined;
}

export interface SignSettingsReadinessResult {
  readonly completedCount: number;
  readonly totalCount: number;
  readonly percent: number;
  readonly items: readonly SignSettingsReadinessItem[];
  readonly nextRecommendedTab: SignSettingsTabKind | null;
}

export const SIGN_SETTINGS_TAB_ID_BY_KIND: Readonly<Record<SignSettingsTabKind, string>> = {
  branding: 'settings-branding',
  reminders: 'settings-reminders',
  profiles: 'settings-profiles',
  deposit: 'settings-deposit',
  playbook: 'settings-playbook',
  'api-keys': 'settings-api-keys',
  ca: 'settings-ca',
  webhooks: 'settings-webhooks',
};

const NAV_GROUP_ORDER: readonly SignSettingsNavGroupId[] = [
  'identity',
  'workflow',
  'compliance',
];

const GROUP_BY_TAB_KIND: Readonly<Record<SignSettingsTabKind, SignSettingsNavGroupId>> = {
  branding: 'identity',
  profiles: 'identity',
  reminders: 'workflow',
  deposit: 'workflow',
  playbook: 'workflow',
  ca: 'compliance',
  'api-keys': 'compliance',
  webhooks: 'compliance',
};

function positiveCount(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

/**
 * Evaluates 5 practical OPC/SME readiness checks from already-loaded settings data.
 * Pure, deterministic, 100% AI-off.
 */
export function buildSignSettingsReadiness(
  input: SignSettingsReadinessInput,
): SignSettingsReadinessResult {
  const availableSet = input.availableTabKinds ? new Set(input.availableTabKinds) : null;
  const isAccessible = (kind: SignSettingsTabKind): boolean =>
    availableSet ? availableSet.has(kind) : true;

  const guardrailsTargetKind: SignSettingsTabKind =
    !availableSet || availableSet.has('deposit') ? 'deposit' : 'playbook';

  const items: SignSettingsReadinessItem[] = [
    {
      id: 'signature',
      done: Boolean(input.hasPersonalSignature),
      targetTabKind: 'profiles',
      targetTabId: SIGN_SETTINGS_TAB_ID_BY_KIND.profiles,
      accessible: isAccessible('profiles'),
    },
    {
      id: 'stamp',
      done: positiveCount(input.activeOrgStampCount),
      targetTabKind: 'profiles',
      targetTabId: SIGN_SETTINGS_TAB_ID_BY_KIND.profiles,
      accessible: isAccessible('profiles'),
    },
    {
      id: 'branding',
      done: Boolean(input.brandingConfigured),
      targetTabKind: 'branding',
      targetTabId: SIGN_SETTINGS_TAB_ID_BY_KIND.branding,
      accessible: isAccessible('branding'),
    },
    {
      id: 'guardrails',
      done: Boolean(input.hasDepositProfile) || positiveCount(input.activePlaybookRuleCount),
      targetTabKind: guardrailsTargetKind,
      targetTabId: SIGN_SETTINGS_TAB_ID_BY_KIND[guardrailsTargetKind],
      accessible: isAccessible(guardrailsTargetKind),
    },
    {
      id: 'automation',
      done:
        Boolean(input.reminderSettingsConfigured) ||
        positiveCount(input.activeWebhookCount) ||
        positiveCount(input.activeApiKeyCount),
      targetTabKind: 'reminders',
      targetTabId: SIGN_SETTINGS_TAB_ID_BY_KIND.reminders,
      accessible: isAccessible('reminders'),
    },
  ];

  const completedCount = items.filter((item) => item.done).length;
  const totalCount = items.length;
  const percent = totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 0;
  const nextItem = items.find((item) => !item.done && item.accessible) ?? null;

  return {
    completedCount,
    totalCount,
    percent,
    items,
    nextRecommendedTab: nextItem ? nextItem.targetTabKind : null,
  };
}

/**
 * Groups sign-settings navigation items into 3 task-oriented sections while preserving
 * every tab kind and its relative order inside each group. Empty groups are omitted.
 */
export function groupSignSettingsNav(
  items: readonly SignSettingsNavItem[],
): readonly SignSettingsNavGroup[] {
  const buckets: Record<SignSettingsNavGroupId, SignSettingsNavItem[]> = {
    identity: [],
    workflow: [],
    compliance: [],
  };

  for (const item of items) {
    const groupId = GROUP_BY_TAB_KIND[item.kind];
    buckets[groupId].push(item);
  }

  return NAV_GROUP_ORDER.filter((groupId) => buckets[groupId].length > 0).map((groupId) => ({
    id: groupId,
    items: buckets[groupId],
  }));
}
