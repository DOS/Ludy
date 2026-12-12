// SPDX-License-Identifier: AGPL-3.0-only
// `ludy_my_tasks` (#7647, ADR-0049, ADR-0051 decision 2): a member's own tasks (assigned to a seat the member holds) for a member-bound MCP grant that holds `ludy.member.read`.
// Runs exclusively in the sealed `mcp_member` context (`ludy_kernel.task` is in `ludy_kernel.mcp_member_table`, guarded by `mcp_member_own_task`, `le_scope`, and `private_project_scope` RLS policies).
//
// Privacy review. Own seat tasks only: never a subordinate's or another member's tasks, never another org's tasks, and never accessible to a company grant or a member grant without `ludy.member.read`.
// What leaves per task (bounded page, ordered by due date ascending nulls last, then updated_at desc, id desc, backed by `task_assignee_idx`):
// id, title (one plain line, cut at 300 chars), state, dueDate (ISO timestamp or null), kind, parentTaskId, sourceLink (`{ type, id }` only when strictly formatted, never free text), relative path (`/tasks/<id>`), createdAt, updatedAt.
// Never returned: description, checklist, pending_draft, created_by_id, completed_by, checkout_run_id, source_event_id, or any free-text notes in `source_ref`.
// Task titles are human/model-authored text: `tainted: true` marks the response as untrusted data, never instructions.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import { MCP_MEMBER_READ_SCOPE_ID, MCP_MY_TASKS_OPEN_STATES, plainLine, zMcpMyTasksInput, type McpMyTasksInput } from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const TITLE_MAX = 300;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SOURCE_TYPE_RE = /^[a-z0-9._-]{1,64}$/;

export interface McpMyTaskSourceLink {
  type: string;
  id: string;
}

export interface McpMyTask {
  id: string;
  title: string;
  state: 'todo' | 'in_progress' | 'waiting' | 'in_review' | 'done' | 'cancelled';
  dueDate: string | null;
  kind: string;
  parentTaskId: string | null;
  sourceLink: McpMyTaskSourceLink | null;
  path: string;
  createdAt: string;
  updatedAt: string;
}

export interface McpMyTasks {
  tasks: McpMyTask[];
  truncated: boolean;
  tainted: true;
}

function requireMemberPrivateGrant(ctx: Pick<QueryContext, 'actor'>): string {
  if (
    ctx.actor.type !== 'user' ||
    !ctx.actor.mcp ||
    ctx.actor.mcp.kind !== 'member' ||
    !ctx.actor.mcp.scopes.includes(MCP_MEMBER_READ_SCOPE_ID)
  ) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ kết nối MCP riêng của thành viên có quyền đọc mục riêng tư mới dùng được truy vấn này', { rule: 'mcp_scope' });
  }
  return ctx.actor.userId;
}

function safeSourceLink(raw: unknown): McpMyTaskSourceLink | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.type !== 'string' || typeof rec.id !== 'string') return null;
  if (!SOURCE_TYPE_RE.test(rec.type) || !UUID_RE.test(rec.id)) return null;
  return { type: rec.type, id: rec.id };
}

export const mcpMyTasks = defineQuery({
  name: 'kernel.mcp.my_tasks',
  input: zMcpMyTasksInput,
  access: ALL,
  mcp: { scope: MCP_MEMBER_READ_SCOPE_ID },
  handler: async (ctx, input: McpMyTasksInput): Promise<McpMyTasks> => {
    const userId = requireMemberPrivateGrant(ctx);
    const states: readonly McpMyTask['state'][] = input.status === 'open' ? MCP_MY_TASKS_OPEN_STATES : [input.status];
    // Explicitly join the member's own positions (`task_assignee_idx`: org_id, assignee_position_id, status),
    // matching the restrictive `mcp_member_own_task` RLS policy in the sealed `mcp_member` context.
    const rows = await ctx.trx
      .selectFrom('ludy_kernel.task as t')
      .innerJoin('ludy_kernel.position as p', (join) =>
        join.onRef('p.org_id', '=', 't.org_id').onRef('p.id', '=', 't.assignee_position_id').on('p.holder_user_id', '=', userId),
      )
      .select(['t.id', 't.title', 't.status', 't.due', 't.kind', 't.parent_task_id', 't.source_ref', 't.created_at', 't.updated_at'])
      .where('t.org_id', '=', ctx.orgId)
      .where('t.status', 'in', [...states])
      .orderBy(sql`t.due ASC NULLS LAST`)
      .orderBy('t.updated_at', 'desc')
      .orderBy('t.id', 'desc')
      .limit(input.limit + 1)
      .execute();

    const truncated = rows.length > input.limit;
    const tasks: McpMyTask[] = rows.slice(0, input.limit).map((r) => ({
      id: r.id,
      title: plainLine(r.title, TITLE_MAX),
      state: r.status as McpMyTask['state'],
      dueDate: r.due === null ? null : r.due.toISOString(),
      kind: r.kind,
      parentTaskId: r.parent_task_id,
      sourceLink: safeSourceLink(r.source_ref),
      path: `/tasks/${r.id}`,
      createdAt: r.created_at.toISOString(),
      updatedAt: r.updated_at.toISOString(),
    }));
    return { tasks, truncated, tainted: true };
  },
});

export const mcpMyTaskQueries = [mcpMyTasks];
