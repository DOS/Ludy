// SPDX-License-Identifier: AGPL-3.0-only
// Strict input contract and bounds for `kernel.mcp.tasks` (`ludy_tasks_list`, #13268):
// company-grant read-only listing of org-visible and standalone tasks for Vy.
import { z } from 'zod';

export const MCP_TASKS_STATES = ['todo', 'in_progress', 'waiting', 'in_review', 'done', 'cancelled'] as const;
export type McpTaskState = (typeof MCP_TASKS_STATES)[number];

export const MCP_TASKS_OPEN_STATES = ['todo', 'in_progress', 'waiting', 'in_review'] as const;

export const MCP_TASKS_DUE_FILTERS = ['all', 'overdue', 'today', 'upcoming'] as const;
export type McpTaskDueFilter = (typeof MCP_TASKS_DUE_FILTERS)[number];

export const MCP_TASKS_DEFAULT = 25;
export const MCP_TASKS_MAX = 50;
export const MCP_TASKS_TITLE_MAX = 300;
export const MCP_TASKS_UPCOMING_DAYS = 7;

export const zMcpTasksInput = z.strictObject({
  status: z
    .enum(['open', ...MCP_TASKS_STATES])
    .default('open')
    .describe('Filter tasks by status: "open" (default: todo, in_progress, waiting, in_review) or one specific state.'),
  due: z
    .enum(MCP_TASKS_DUE_FILTERS)
    .default('all')
    .describe('Filter tasks by due date: "all" (default), "overdue" (due before now), "today" (due today in Vietnam time), or "upcoming" (due in the next 7 days in Vietnam time).'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MCP_TASKS_MAX)
    .default(MCP_TASKS_DEFAULT)
    .describe(`How many tasks to return, due earliest first then most recently updated (1 to ${MCP_TASKS_MAX}, default ${MCP_TASKS_DEFAULT}).`),
});

export type McpTasksInput = z.infer<typeof zMcpTasksInput>;
