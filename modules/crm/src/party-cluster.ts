// SPDX-License-Identifier: AGPL-3.0-only
// Index-backed party duplicate-cluster resolution (#12652).
// `ludy_kernel.party` enforces one-level duplicate links via `party_duplicate_guard` (a kept party is never
// itself a duplicate, and a party with duplicates cannot become one) and maintains `party_pkey (org_id, id)`
// plus partial index `party_duplicate_of_idx (org_id, duplicate_of) WHERE duplicate_of IS NOT NULL`.
// Splitting canonical and duplicate lookups into a UNION ALL lets PostgreSQL use both indexes and pass the
// resolved member IDs as `party_id = ANY($cluster::uuid[])`, so downstream queries on `sales_order`,
// `customer_service_pack`, and `deal` use their `(org_id, party_id)` indexes instead of scanning the whole org.
import { sql } from 'kysely';
import type { CommandContext, QueryContext } from '@ludy/kernel-runtime';

type DbReader = Pick<QueryContext, 'trx' | 'orgId'> | Pick<CommandContext, 'trx' | 'orgId'>;

export interface PartyClusterMember {
  memberId: string;
  canonicalId: string;
}

/**
 * Builds the index-backed SQL query resolving canonical party IDs into `(member_id, canonical_id)` pairs
 * matching `COALESCE(p.duplicate_of, p.id) = ANY(uniqueIds)` (exported for EXPLAIN verification, #12652).
 */
export function buildCanonicalPartyClustersQuery(orgId: string, uniqueIds: readonly string[]) {
  return sql<{ member_id: string; canonical_id: string }>`
    SELECT p.id AS member_id, p.id AS canonical_id
    FROM ludy_kernel.party p
    WHERE p.org_id = ${orgId}::uuid
      AND p.id = ANY(${uniqueIds}::uuid[])
      AND p.duplicate_of IS NULL
    UNION ALL
    SELECT p.id AS member_id, p.duplicate_of AS canonical_id
    FROM ludy_kernel.party p
    WHERE p.org_id = ${orgId}::uuid
      AND p.duplicate_of IS NOT NULL
      AND p.duplicate_of = ANY(${uniqueIds}::uuid[])
  `;
}

/**
 * Resolves a set of canonical party IDs into every `(memberId, canonicalId)` row whose
 * `COALESCE(duplicate_of, id)` matches one of `canonicalIds`, using `party_pkey` and `party_duplicate_of_idx`.
 */
export async function resolveCanonicalPartyClusters(
  ctx: DbReader,
  canonicalIds: readonly string[],
): Promise<PartyClusterMember[]> {
  if (canonicalIds.length === 0) return [];
  const uniqueIds = [...new Set(canonicalIds)];
  const res = await buildCanonicalPartyClustersQuery(ctx.orgId, uniqueIds).execute(ctx.trx);
  return res.rows.map((r) => ({ memberId: r.member_id, canonicalId: r.canonical_id }));
}

/**
 * Resolves one canonical party ID into all member party IDs in its duplicate cluster (the keeper itself plus
 * every party with `duplicate_of = canonicalId`), using `party_pkey` and `party_duplicate_of_idx`.
 */
export async function resolveCanonicalPartyClusterIds(
  ctx: DbReader,
  canonicalId: string,
): Promise<string[]> {
  const res = await sql<{ member_id: string }>`
    SELECT p.id AS member_id
    FROM ludy_kernel.party p
    WHERE p.org_id = ${ctx.orgId}::uuid
      AND p.id = ${canonicalId}::uuid
      AND p.duplicate_of IS NULL
    UNION ALL
    SELECT p.id AS member_id
    FROM ludy_kernel.party p
    WHERE p.org_id = ${ctx.orgId}::uuid
      AND p.duplicate_of IS NOT NULL
      AND p.duplicate_of = ${canonicalId}::uuid
  `.execute(ctx.trx);
  return res.rows.map((r) => r.member_id);
}
