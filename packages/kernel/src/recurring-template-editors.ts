// SPDX-License-Identifier: AGPL-3.0-only
// Shared helper resolving immutable recurring expense template editor IDs for finance.voucher.record proposals (#13776).
// Reused by kernel.inbox.get (canApprove), notifications, proposal reminders, and finance.voucher.record execution
// so UI visibility, reminder targeting, and execution-time P10 enforcement share one source of truth without editing
// shared-core approval.ts or ludy_kernel SQL functions.
import { sql, type Transaction } from 'kysely';
import type { Database } from '@ludy/db';
import type { ProposalPolicyInput } from './approval.ts';

export async function recurringTemplateEditorIdsForProposals(
  trx: Transaction<Database>,
  orgId: string,
  proposalIds: readonly string[],
): Promise<Map<string, string[]>> {
  const uniqueIds = [...new Set(proposalIds)];
  const out = new Map<string, string[]>();
  if (uniqueIds.length === 0) return out;

  // recurring_expense_generation_proposal_uq enforces uniqueness on (org_id, proposal_id) (20270517030000);
  // aggregating with array_agg(DISTINCT u) keeps the lookup O(1) per proposal as defense in depth.
  const { rows } = await sql<{
    proposal_id: string;
    editor_ids: string[];
  }>`
    WITH scoped AS (
      SELECT g.org_id, g.proposal_id, g.template_id, g.template_editor_ids
      FROM ludy_finance.recurring_expense_generation g
      WHERE g.org_id = ${orgId}::uuid
        AND g.proposal_id = ANY (${uniqueIds}::uuid[])
    ),
    combined AS (
      SELECT s.proposal_id, u
      FROM scoped s
      CROSS JOIN LATERAL pg_catalog.unnest(COALESCE(s.template_editor_ids, ARRAY[]::uuid[])) AS u
      WHERE u IS NOT NULL
      UNION
      SELECT s.proposal_id, u
      FROM scoped s
      INNER JOIN ludy_finance.recurring_expense_template t
        ON t.org_id = s.org_id AND t.id = s.template_id
      CROSS JOIN LATERAL pg_catalog.unnest(
        COALESCE(t.editor_user_ids, ARRAY[]::uuid[])
        || CASE WHEN t.created_by IS NOT NULL THEN ARRAY[t.created_by] ELSE ARRAY[]::uuid[] END
      ) AS u
      WHERE pg_catalog.cardinality(s.template_editor_ids) = 0
        AND u IS NOT NULL
    )
    SELECT c.proposal_id, pg_catalog.array_agg(DISTINCT c.u ORDER BY c.u) AS editor_ids
    FROM combined c
    GROUP BY c.proposal_id
  `.execute(trx);

  for (const row of rows) {
    if (row.editor_ids && row.editor_ids.length > 0) {
      out.set(row.proposal_id, row.editor_ids);
    }
  }
  return out;
}

export function mergeRecurringCoAuthors<T extends ProposalPolicyInput>(
  proposal: T,
  templateEditors: readonly string[] | undefined,
): T {
  if (!templateEditors || templateEditors.length === 0) return proposal;
  const merged = [...new Set([...(proposal.co_authors ?? []), ...templateEditors])];
  return { ...proposal, co_authors: merged };
}

export async function withRecurringTemplateCoAuthors<T extends ProposalPolicyInput>(
  trx: Transaction<Database>,
  orgId: string,
  proposalId: string | undefined,
  proposal: T,
): Promise<T> {
  if (!proposalId || proposal.command !== 'finance.voucher.record') return proposal;
  const byProposal = await recurringTemplateEditorIdsForProposals(trx, orgId, [proposalId]);
  return mergeRecurringCoAuthors(proposal, byProposal.get(proposalId));
}
