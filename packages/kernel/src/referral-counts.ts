// SPDX-License-Identifier: AGPL-3.0-only
// Batched referral counts per party (#8184): distinct referred customers and how many of them have at least one won
// referred deal. Reads `ludy_crm.deal` and `ludy_crm.pipeline_stage` under caller RLS so `kernel.mcp.parties`,
// `kernel.mcp.party_timeline`, and `crm.contact.list`/`crm.contact.get` share one canonical, duplicate-aware count
// with zero N+1 queries. Migrations always create the CRM tables; zero rows yield `{ customers: 0, won: 0 }`.
import { sql } from 'kysely';
import type { PartyReferralCounts } from '@ludy/kernel-contract';
import type { QueryContext } from '@ludy/kernel-runtime';

export const ZERO_REFERRAL_COUNTS: PartyReferralCounts = Object.freeze({ customers: 0, won: 0 });

export async function resolvePartyReferralCounts(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  partyIds: readonly string[],
): Promise<Map<string, PartyReferralCounts>> {
  const uniqueIds = [...new Set(partyIds)];
  const out = new Map<string, PartyReferralCounts>();
  if (uniqueIds.length === 0) return out;
  for (const id of uniqueIds) out.set(id, { customers: 0, won: 0 });

  const { rows } = await sql<{ party_id: string; customers: number; won: number }>`
    WITH requested AS (
      SELECT p.id AS party_id, pg_catalog.coalesce(p.duplicate_of, p.id) AS canonical_id
      FROM ludy_kernel.party p
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.id = ANY(${uniqueIds}::uuid[])
    ),
    referrer_cluster AS (
      SELECT r.party_id AS requested_id, r.canonical_id, member.id AS referrer_id
      FROM requested r
      JOIN ludy_kernel.party member
        ON member.org_id = ${ctx.orgId}::uuid
       AND (member.id = r.canonical_id OR member.duplicate_of = r.canonical_id)
    )
    SELECT
      rc.requested_id AS party_id,
      pg_catalog.count(DISTINCT pg_catalog.coalesce(cust.duplicate_of, d.party_id))::int AS customers,
      pg_catalog.count(DISTINCT pg_catalog.coalesce(cust.duplicate_of, d.party_id)) FILTER (WHERE s.kind = 'won')::int AS won
    FROM referrer_cluster rc
    JOIN ludy_crm.deal d
      ON d.org_id = ${ctx.orgId}::uuid
     AND d.referred_by_party_id = rc.referrer_id
    JOIN ludy_crm.pipeline_stage s
      ON s.org_id = d.org_id
     AND s.id = d.stage_id
    LEFT JOIN ludy_kernel.party cust
      ON cust.org_id = d.org_id
     AND cust.id = d.party_id
    WHERE pg_catalog.coalesce(cust.duplicate_of, d.party_id) <> rc.canonical_id
    GROUP BY rc.requested_id`.execute(ctx.trx);

  for (const r of rows) {
    out.set(r.party_id, { customers: r.customers, won: r.won });
  }
  return out;
}
