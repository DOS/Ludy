// SPDX-License-Identifier: AGPL-3.0-only
// The one way an MCP connection reads a reviewer's decision on its own Email campaign drafts (#6590). `ludy_email.campaign_approval` is closed to an agent
// context by policy, so this goes through the definer function `ludy_kernel.mcp_email_latest_decisions()`: the org, grant and grantor come from the sealed
// context, never from here, and the rows are only the latest decision (decision, revision, reason, time) of each AI draft this connection made that is still a draft.
import { sql } from 'kysely';

export interface McpLatestDecisionRow {
  campaign_id: string;
  decision: 'approved' | 'rejected';
  revision: number;
  reason: string | null;
  decided_at: Date;
}

export function mcpLatestDecisions() {
  return sql<McpLatestDecisionRow>`ludy_kernel.mcp_email_latest_decisions()`;
}
