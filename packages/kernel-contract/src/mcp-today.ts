// SPDX-License-Identifier: AGPL-3.0-only
// Strict input contract and bounds for `kernel.mcp.today` (`ludy_today`, #13268):
// company-grant self-contained Today summary read for Vy combining cross-app signals,
// pending Approval Inbox proposals, open org/standalone tasks, and waiting Inbox conversations.
import { z } from 'zod';

export const MCP_TODAY_HIGHLIGHTS_DEFAULT = 5;
export const MCP_TODAY_HIGHLIGHTS_MAX = 15;

export const zMcpTodayInput = z.strictObject({
  limit: z
    .number()
    .int()
    .min(1)
    .max(MCP_TODAY_HIGHLIGHTS_MAX)
    .default(MCP_TODAY_HIGHLIGHTS_DEFAULT)
    .describe(`Maximum number of highlight rows per section (proposals, tasks, conversations): 1 to ${MCP_TODAY_HIGHLIGHTS_MAX}, default ${MCP_TODAY_HIGHLIGHTS_DEFAULT}.`),
});

export type McpTodayInput = z.infer<typeof zMcpTodayInput>;
