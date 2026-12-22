// SPDX-License-Identifier: AGPL-3.0-only
// The features of the shell. A feature shows only when the signed-in org runs its module and the token carries its scope
// (the kernel answers both in /api/extension/me), and it asks the browser for its permissions only when the member turns
// it on. Meetings is the first and, for now, the only one.
import { MEETINGS_OPTIONAL_HOST_PERMISSIONS, MEETINGS_OPTIONAL_PERMISSIONS, WEB_CLIPPER_OPTIONAL_PERMISSIONS } from './manifest-policy.ts';

export type FeatureId = 'meetings' | 'notes';

// Core capture permissions required to record via activeTab (preserved for seamless upgrades of existing users).
export const MEETINGS_CORE_PERMISSIONS = Object.freeze(['offscreen', 'tabCapture', 'activeTab'] as const);

export interface Feature {
  id: FeatureId;
  scope: FeatureId;
  // The browser permissions asked when the feature itself turns on; Quick Capture needs none (Web Clipper opts in separately).
  permissions: readonly string[];
  // Optional host origins asked only when the feature turns on, and revoked when turned off.
  origins?: readonly string[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    if (Array.isArray(value)) return false;
    return Object.prototype.toString.call(value) === '[object Object]';
  } catch {
    return false;
  }
}

function readOwn(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function hasOwnTrue(record: Record<string, unknown>, key: string, fallbackOnThrow = false): boolean {
  try {
    return Object.hasOwn(record, key) && record[key] === true;
  } catch {
    return fallbackOnThrow;
  }
}

function uniqueFiltered(items: readonly string[], exclude?: ReadonlySet<string>): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item) || exclude?.has(item)) continue;
    seen.add(item);
    result.push(item);
  }
  return result;
}

const MEETINGS_PERMISSIONS_SNAPSHOT: readonly string[] = Object.freeze(uniqueFiltered(MEETINGS_OPTIONAL_PERMISSIONS));
const WEB_CLIPPER_PERMISSIONS_SNAPSHOT: readonly string[] = Object.freeze(uniqueFiltered(WEB_CLIPPER_OPTIONAL_PERMISSIONS));
const MEETINGS_ORIGINS_SNAPSHOT: readonly string[] = Object.freeze(uniqueFiltered(MEETINGS_OPTIONAL_HOST_PERMISSIONS));
const EMPTY_PERMISSIONS: readonly string[] = Object.freeze([]);
const MEETINGS_PERMISSION_SET: ReadonlySet<string> = new Set(MEETINGS_PERMISSIONS_SNAPSHOT);
const WEB_CLIPPER_PERMISSION_SET: ReadonlySet<string> = new Set(WEB_CLIPPER_PERMISSIONS_SNAPSHOT);

const MEETINGS_FEATURE: Feature = Object.freeze<Feature>({
  id: 'meetings',
  scope: 'meetings',
  permissions: MEETINGS_PERMISSIONS_SNAPSHOT,
  origins: MEETINGS_ORIGINS_SNAPSHOT,
});

const NOTES_FEATURE: Feature = Object.freeze<Feature>({
  id: 'notes',
  scope: 'notes',
  permissions: EMPTY_PERMISSIONS,
});

export const FEATURES: readonly Feature[] = Object.freeze([MEETINGS_FEATURE, NOTES_FEATURE]);
const KNOWN_FEATURE_SCOPES: ReadonlySet<string> = new Set<string>(FEATURES.map((f) => f.scope));
const MAX_SCOPES_SCAN = 256;

// Permissions to hand back when turning a feature off: keep shared permissions if the other feature using them is still on.
export function permissionsToRemove(turningOff: 'meetings' | 'clipper', enabled: Record<string, boolean>): string[] {
  if (turningOff === 'meetings') {
    // When enabled state is malformed or unreadable, preserve shared clipper permissions and only drop unshared meetings ones.
    const keepClipper = !isPlainRecord(enabled) || hasOwnTrue(enabled, 'clipper', true);
    return uniqueFiltered(MEETINGS_PERMISSIONS_SNAPSHOT, keepClipper ? WEB_CLIPPER_PERMISSION_SET : undefined);
  }
  if (turningOff === 'clipper') {
    // Fail closed without dropping shared permissions when enabled state is malformed or unreadable.
    const keepMeetings = !isPlainRecord(enabled) || hasOwnTrue(enabled, 'meetings', true);
    return uniqueFiltered(WEB_CLIPPER_PERMISSIONS_SNAPSHOT, keepMeetings ? MEETINGS_PERMISSION_SET : undefined);
  }
  return [];
}

// Optional host origins to revoke when turning a feature off (only Meetings requests the 4 pinned call origins).
export function originsToRemove(turningOff: 'meetings' | 'clipper', enabled?: Record<string, boolean>): string[] {
  if (turningOff !== 'meetings') return [];
  const keep = new Set<string>();
  if (enabled !== undefined) {
    const validEnabled = isPlainRecord(enabled);
    for (const feature of FEATURES) {
      if (feature.id === turningOff || !feature.origins) continue;
      if (!validEnabled || hasOwnTrue(enabled, feature.id, true)) {
        for (const origin of feature.origins) keep.add(origin);
      }
    }
  }
  return uniqueFiltered(MEETINGS_ORIGINS_SNAPSHOT, keep);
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
  const rawMe: unknown = me;
  if (!isPlainRecord(rawMe)) return [];
  try {
    const rawScopes = readOwn(rawMe, 'scopes');
    const rawFeatures = readOwn(rawMe, 'features');
    if (!Array.isArray(rawScopes) || !isPlainRecord(rawFeatures)) return [];
    const scopeSet = new Set<string>();
    const scopeLimit = Math.min(rawScopes.length, MAX_SCOPES_SCAN);
    for (let i = 0; i < scopeLimit; i += 1) {
      if (!Object.hasOwn(rawScopes, i)) continue;
      const scope: unknown = rawScopes[i];
      if (typeof scope === 'string' && KNOWN_FEATURE_SCOPES.has(scope)) scopeSet.add(scope);
    }
    return FEATURES.filter((f) => hasOwnTrue(rawFeatures, f.id, false) && scopeSet.has(f.scope));
  } catch {
    return [];
  }
}
