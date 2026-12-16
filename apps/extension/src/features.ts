// SPDX-License-Identifier: AGPL-3.0-only
// The features of the shell. A feature shows only when the signed-in org runs its module and the token carries its scope
// (the kernel answers both in /api/extension/me), and it asks the browser for its permissions only when the member turns
// it on. Meetings is the first and, for now, the only one.
import { MEETINGS_OPTIONAL_HOST_PERMISSIONS, MEETINGS_OPTIONAL_PERMISSIONS, WEB_CLIPPER_OPTIONAL_PERMISSIONS } from './manifest-policy.ts';

export type FeatureId = 'meetings' | 'notes';

// Core capture permissions required to record via activeTab (preserved for seamless upgrades of existing users).
export const MEETINGS_CORE_PERMISSIONS = ['offscreen', 'tabCapture', 'activeTab'] as const;

export interface Feature {
  id: FeatureId;
  scope: FeatureId;
  // The browser permissions asked when the feature itself turns on; Quick Capture needs none (Web Clipper opts in separately).
  permissions: readonly string[];
  // Optional host origins asked only when the feature turns on, and revoked when turned off.
  origins?: readonly string[];
}

export const FEATURES: readonly Feature[] = [
  { id: 'meetings', scope: 'meetings', permissions: MEETINGS_OPTIONAL_PERMISSIONS, origins: MEETINGS_OPTIONAL_HOST_PERMISSIONS },
  { id: 'notes', scope: 'notes', permissions: [] },
];

// Permissions to hand back when turning a feature off: keep shared permissions if the other feature using them is still on.
export function permissionsToRemove(turningOff: 'meetings' | 'clipper', enabled: Record<string, boolean>): string[] {
  const dropping = turningOff === 'meetings' ? MEETINGS_OPTIONAL_PERMISSIONS : WEB_CLIPPER_OPTIONAL_PERMISSIONS;
  const kept = turningOff === 'meetings'
    ? (enabled.clipper === true ? WEB_CLIPPER_OPTIONAL_PERMISSIONS : [])
    : (enabled.meetings === true ? MEETINGS_OPTIONAL_PERMISSIONS : []);
  const keep = new Set<string>(kept);
  return dropping.filter((p) => !keep.has(p));
}

// Optional host origins to revoke when turning a feature off (only Meetings requests the 4 pinned call origins).
export function originsToRemove(turningOff: 'meetings' | 'clipper'): string[] {
  return turningOff === 'meetings' ? [...MEETINGS_OPTIONAL_HOST_PERMISSIONS] : [];
}

export interface Me {
  tokenId: string;
  orgId: string;
  orgName?: string | null;
  scopes: readonly string[];
  expiresAt: string;
  // `agenda` (B2) is set when the token holds the agenda scope and the org runs meetings; it is not a Feature of the shell.
  features: Record<string, boolean>;
}

// The features the member sees: the org runs the module and the token holds the scope.
export function visibleFeatures(me: Pick<Me, 'scopes' | 'features'> | null): Feature[] {
  if (!me) return [];
  return FEATURES.filter((f) => me.scopes.includes(f.scope) && me.features[f.id] === true);
}
