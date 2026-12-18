// SPDX-License-Identifier: AGPL-3.0-only
// Internal admin Client Portal cross-org and cache-epoch mutation guards (#9787, #9331, #9364).
// Kept separate from project-portal.ts so unauthenticated public routes (/-/portal/*, /-/intake/*)
// never pull authenticated workspace RPC or auth client chunks.
import type { QueryClient, QueryKey } from '@tanstack/react-query';
import { getCacheEpoch } from './cache-epoch.ts';
import { captureCurrentOrg, isSameOrgContext } from './project-optimistic.ts';

export interface PortalOrgEpochContext {
  originOrg: string | null;
  originEpoch: number;
}

export function capturePortalOrgEpochContext(qc: QueryClient): PortalOrgEpochContext {
  return {
    originOrg: captureCurrentOrg(),
    originEpoch: getCacheEpoch(qc),
  };
}

export function isSamePortalOrgEpochContext(
  qc: QueryClient,
  ctx: PortalOrgEpochContext | undefined,
): boolean {
  if (!ctx) return true;
  return isSameOrgContext(ctx.originOrg) && getCacheEpoch(qc) === ctx.originEpoch;
}

export function invalidateProjectPortalQueries(
  qc: QueryClient,
  queryKeys: readonly QueryKey[],
  ctx: PortalOrgEpochContext | undefined,
): boolean {
  if (!isSamePortalOrgEpochContext(qc, ctx)) return false;
  for (const queryKey of queryKeys) {
    void qc.invalidateQueries({ queryKey });
  }
  return true;
}
