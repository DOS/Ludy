// SPDX-License-Identifier: AGPL-3.0-only
// Pure logic for the Account & Privacy screen (issue #5660): safe web portal & legal URL derivation,
// app version and server host formatting, role gating, and full local wipe on device disconnect.

import {
  APP_VERSION,
  LUDY_HOME_URL,
  LUDY_LEGAL_ORIGIN,
  PRIVACY_POLICY_URL,
  normalizeServerUrl,
  resolveWebAppOrigin,
  serverAllowed,
  type ServerPolicy,
} from '../../config.ts';
import type { MessageKey } from '../../i18n.ts';
import { buildWebUrl, isSafeExternalWebUrl, isValidOrgSlug } from '../approvals/format.ts';
import type { OrgDetail } from '../approvals/model.ts';

export type AccountWebTarget = 'personal-data' | 'org-offboarding' | 'security-sessions';
export type LegalLinkKind = 'privacy' | 'home';

const ACCOUNT_TARGET_PATH: Record<AccountWebTarget, string> = {
  'personal-data': '/personal-data',
  'org-offboarding': '/settings/data',
  'security-sessions': '/settings/security',
};

const ROLE_LABEL_KEYS: Record<OrgDetail['role'], MessageKey> = {
  owner: 'account.role.owner',
  admin: 'account.role.admin',
  member: 'account.role.member',
  viewer: 'account.role.viewer',
};

export function roleLabelKey(role: OrgDetail['role']): MessageKey {
  return ROLE_LABEL_KEYS[role];
}

/**
 * Only organization owners and admins can open `/<slug>/personal-data` on the web app.
 */
export function canManagePersonalData(role: OrgDetail['role'] | null | undefined): boolean {
  return role === 'owner' || role === 'admin';
}

/**
 * Resolves the mobile app version from an explicit override, build-time public env, or APP_VERSION fallback.
 */
export function resolveAppVersion(override?: string | null): string {
  const fromOverride = override?.trim();
  if (fromOverride) return fromOverride;
  const fromEnv = typeof process !== 'undefined' ? process.env['EXPO_PUBLIC_APP_VERSION']?.trim() : undefined;
  return fromEnv || APP_VERSION;
}

/**
 * Returns strictly the normalized origin (`https:` or loopback `http:`) of the configured server, never credentials or paths.
 */
export function formatSafeServerHost(serverUrl: string): string | null {
  return normalizeServerUrl(serverUrl);
}

/**
 * Derives a validated web portal URL for account/privacy management (`personal-data`, `org-offboarding`, `security-sessions`).
 * Resolves split-origin Ludy Cloud (`api.ludy.vn` -> `app.ludy.vn` or explicit `EXPO_PUBLIC_LUDY_APP_URL`) while keeping
 * single-origin self-hosted servers on their own origin. Rejects unsafe schemes, credentials, traversal, and disallowed servers.
 */
export function buildAccountWebUrl(
  serverUrl: string,
  orgSlug: string | null,
  target: AccountWebTarget,
  policy?: ServerPolicy,
  explicitAppUrl?: string | null,
): string | null {
  const apiOrigin = normalizeServerUrl(serverUrl);
  if (!apiOrigin) return null;
  if (policy && !serverAllowed(policy, apiOrigin)) return null;

  const webOrigin = resolveWebAppOrigin(apiOrigin, explicitAppUrl);
  if (!webOrigin) return null;

  let url: string | null;
  if (orgSlug === null) {
    url = target === 'org-offboarding' ? null : buildWebUrl(webOrigin, null, '/');
  } else {
    if (!isValidOrgSlug(orgSlug)) return null;
    url = buildWebUrl(webOrigin, orgSlug, ACCOUNT_TARGET_PATH[target]);
  }

  if (!url) return null;
  return isSafeExternalWebUrl(url, webOrigin) ? url : null;
}

/**
 * Returns the validated HTTPS URL and allowed origin for Ludy's public Privacy Policy or main site/support link.
 */
export function resolveSafeLegalLink(kind: LegalLinkKind): { url: string; allowedOrigin: string } | null {
  const url = kind === 'privacy' ? PRIVACY_POLICY_URL : LUDY_HOME_URL;
  if (!isSafeExternalWebUrl(url, LUDY_LEGAL_ORIGIN)) return null;
  return { url, allowedOrigin: LUDY_LEGAL_ORIGIN };
}

export interface WipeLocalDataDeps {
  clearQueryCache: () => void;
  clearApprovalsCache: () => Promise<void>;
  clearContactsCache: () => Promise<void>;
  clearConversationsCache: () => Promise<void>;
  clearDealsCache?: () => Promise<void>;
  clearMeetingsCache: () => Promise<void>;
  clearMeetingRecordingQueue?: () => Promise<void>;
  clearCaptureQueue: () => Promise<void>;
  clearTeamworkCache?: () => Promise<void>;
  clearTeamworkBriefCache?: () => Promise<void>;
  clearTeamworkEodCache?: () => Promise<void>;
  clearTeamworkProjectsCache?: () => Promise<void>;
  clearTeamworkBoqCache?: () => Promise<void>;
  clearTeamworkFieldOpsCache?: () => Promise<void>;
  clearTeamworkSnagsWarrantyCache?: () => Promise<void>;
  clearTeamworkProofsCache?: () => Promise<void>;
  clearTeamworkSiteLogsCache?: () => Promise<void>;
  clearTeamworkManagerApprovalsCache?: () => Promise<void>;
  clearTeamworkSopCache?: () => Promise<void>;
  clearTeamworkCaptureQueue?: () => Promise<void>;
  clearTeamworkMaterialsQueue?: () => Promise<void>;
  clearTeamworkPunchHandoverQueue?: () => Promise<void>;
  clearTeamworkEquipmentQueue?: () => Promise<void>;
  clearTeamworkDrawingsCache?: () => Promise<void>;
  clearTeamworkDrawingsQueue?: () => Promise<void>;
  clearTeamworkPhotoQueue?: () => Promise<void>;
  clearTeamworkSiteLogPhotoQueue?: () => Promise<void>;
  clearTeamworkTimeQueue?: () => Promise<void>;
  clearDeploymentAi: () => void;
}

/**
 * Wipes all cached tenant/user state and pending local capture queue entries from memory and secure store.
 * Uses `allSettled` so one cache failure never prevents clearing the rest.
 */
export async function wipeLocalMobileData(deps: WipeLocalDataDeps): Promise<void> {
  deps.clearQueryCache();
  deps.clearDeploymentAi();
  await Promise.allSettled([
    deps.clearApprovalsCache(),
    deps.clearContactsCache(),
    deps.clearConversationsCache(),
    ...(deps.clearDealsCache ? [deps.clearDealsCache()] : []),
    deps.clearMeetingsCache(),
    ...(deps.clearMeetingRecordingQueue ? [deps.clearMeetingRecordingQueue()] : []),
    deps.clearCaptureQueue(),
    ...(deps.clearTeamworkCache ? [deps.clearTeamworkCache()] : []),
    ...(deps.clearTeamworkBriefCache ? [deps.clearTeamworkBriefCache()] : []),
    ...(deps.clearTeamworkEodCache ? [deps.clearTeamworkEodCache()] : []),
    ...(deps.clearTeamworkProjectsCache ? [deps.clearTeamworkProjectsCache()] : []),
    ...(deps.clearTeamworkBoqCache ? [deps.clearTeamworkBoqCache()] : []),
    ...(deps.clearTeamworkFieldOpsCache ? [deps.clearTeamworkFieldOpsCache()] : []),
    ...(deps.clearTeamworkSnagsWarrantyCache ? [deps.clearTeamworkSnagsWarrantyCache()] : []),
    ...(deps.clearTeamworkProofsCache ? [deps.clearTeamworkProofsCache()] : []),
    ...(deps.clearTeamworkSiteLogsCache ? [deps.clearTeamworkSiteLogsCache()] : []),
    ...(deps.clearTeamworkManagerApprovalsCache ? [deps.clearTeamworkManagerApprovalsCache()] : []),
    ...(deps.clearTeamworkSopCache ? [deps.clearTeamworkSopCache()] : []),
    ...(deps.clearTeamworkCaptureQueue ? [deps.clearTeamworkCaptureQueue()] : []),
    ...(deps.clearTeamworkMaterialsQueue ? [deps.clearTeamworkMaterialsQueue()] : []),
    ...(deps.clearTeamworkPunchHandoverQueue ? [deps.clearTeamworkPunchHandoverQueue()] : []),
    ...(deps.clearTeamworkEquipmentQueue ? [deps.clearTeamworkEquipmentQueue()] : []),
    ...(deps.clearTeamworkDrawingsCache ? [deps.clearTeamworkDrawingsCache()] : []),
    ...(deps.clearTeamworkDrawingsQueue ? [deps.clearTeamworkDrawingsQueue()] : []),
    ...(deps.clearTeamworkPhotoQueue ? [deps.clearTeamworkPhotoQueue()] : []),
    ...(deps.clearTeamworkSiteLogPhotoQueue ? [deps.clearTeamworkSiteLogPhotoQueue()] : []),
    ...(deps.clearTeamworkTimeQueue ? [deps.clearTeamworkTimeQueue()] : []),
  ]);
}

export interface DisconnectDeviceDeps extends WipeLocalDataDeps {
  signOut: () => Promise<void>;
}

/**
 * Signs out the device (revoking on the server if online/unlocked and clearing SecureStore session)
 * and guarantees all local caches and offline receipt capture queues are wiped.
 */
export async function disconnectDeviceAndWipe(deps: DisconnectDeviceDeps): Promise<void> {
  try {
    await deps.signOut();
  } finally {
    await wipeLocalMobileData(deps);
  }
}
