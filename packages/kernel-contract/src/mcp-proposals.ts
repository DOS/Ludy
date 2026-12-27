// SPDX-License-Identifier: AGPL-3.0-only
// Strict input contract and bounds for `kernel.mcp.proposals` (`ludy_proposals_list`, #13268):
// company-grant read-only listing of org Approval Inbox proposals for Vy.
import { z } from 'zod';

export const MCP_PROPOSALS_STATES = ['pending', 'approved', 'rejected', 'expired', 'failed'] as const;
export type McpProposalState = (typeof MCP_PROPOSALS_STATES)[number];

export const MCP_PROPOSALS_DEFAULT = 25;
export const MCP_PROPOSALS_MAX = 50;
export const MCP_PROPOSALS_TITLE_MAX = 200;
export const MCP_PROPOSALS_KIND_MAX = 120;

export const zMcpProposalsInput = z.strictObject({
  status: z
    .enum(MCP_PROPOSALS_STATES)
    .default('pending')
    .describe('Filter Approval Inbox proposals by state: "pending" (default), "approved", "rejected", "expired", or "failed".'),
  kind: z
    .string()
    .trim()
    .min(1)
    .max(MCP_PROPOSALS_KIND_MAX)
    .optional()
    .describe('Optional exact proposal kind filter (for example "finance.purchase", "crm.quote_send", or "kernel.conversation_reply").'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MCP_PROPOSALS_MAX)
    .default(MCP_PROPOSALS_DEFAULT)
    .describe(`How many proposals to return, newest first (1 to ${MCP_PROPOSALS_MAX}, default ${MCP_PROPOSALS_DEFAULT}).`),
});

export type McpProposalsInput = z.infer<typeof zMcpProposalsInput>;
