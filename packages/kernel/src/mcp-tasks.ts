// SPDX-License-Identifier: AGPL-3.0-only
// `ludy_tasks_list` (#13268, ADR-0051 decision 2): bounded read-only listing of open org-visible and standalone tasks for Vy.
// Strictly gated to owner/admin company MCP grants holding `ludy.read` (refuses member-bound grants and browser sessions).
// Keep `ludy_my_tasks` (`kernel.mcp.my_tasks`) member-scoped under `ludy.member.read`.
//
// Privacy review. Runs in the sealed `mcp_company` context where Postgres RLS (`private_project_scope`, `briefing_sealed_closed`,
// `le_scope`, and tenant `org_id`) automatically excludes private-project tasks and sealed briefings; the query also applies
// an explicit `t.kind IS DISTINCT FROM 'member_briefing'` filter as defense in depth, and resolves `parentTaskId` through
// an RLS-protected LEFT JOIN on `ludy_kernel.task` so a private-project parent task ID is masked to `null`.
// What leaves per task (ordered by due ascending nulls last, updated_at desc, id desc, bounded by MCP_TASKS_MAX):
// id, title (one plain line cut at 300 chars), state, dueDate (ISO timestamp or null), overdue boolean, kind,
// assigneePositionId (seat UUID or null), assigneeTitle (plain-line seat title or null; never holder_user_id),
// parentTaskId (visible parent UUID or null), sourceLink (`{ type, id }` strictly validated, never free text),
// path (`/tasks/<id>`), createdAt, updatedAt.
// Never returned: description, checklist, pending_draft, created_by_id, completed_by, checkout_run_id, source_event_id,
// seat holder user IDs, private parent task IDs, or free-text `source_ref` notes.
// Task titles and seat titles are human/AI text: `tainted: true` marks the response as data, never instructions.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  MCP_TASKS_OPEN_STATES,
  MCP_TASKS_TITLE_MAX,
  MCP_TASKS_UPCOMING_DAYS,
  plainLine,
  vietnamDayBounds,
  vietnamToday,
  zMcpTasksInput,
  type McpTaskDueFilter,
  type McpTaskState,
  type McpTasksInput,
} from '@ludy/kernel-contract';
import { defineQuery, requireMcpGrant, type QueryContext } from '@ludy/kernel-runtime';

const GRANTORS: readonly MemberRole[] = ['owner', 'admin'];
const SEAT_TITLE_MAX = 200;
const DAY_MS = 86_400_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SOURCE_TYPE_RE = /^[a-z0-9._-]{1,64}$/;
const OPEN_STATE_SET = new Set<string>(MCP_TASKS_OPEN_STATES);

export interface McpTaskSourceLink {
  type: string;
  id: string;
}

export interface McpTaskRow {
  id: string;
  title: string;
  state: McpTaskState;
  dueDate: string | null;
  overdue: boolean;
  kind: string;
  assigneePositionId: string | null;
  assigneeTitle: string | null;
  parentTaskId: string | null;
  sourceLink: McpTaskSourceLink | null;
  path: string;
  createdAt: string;
  updatedAt: string;
}

export interface McpTasks {
  tasks: McpTaskRow[];
  total: number;
  truncated: boolean;
  tainted: true;
}

export interface McpTasksWithCounts {
  result: McpTasks;
  overdueCount: number;
  dueTodayCount: number;
}

function safeSourceLink(raw: unknown): McpTaskSourceLink | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.type !== 'string' || typeof rec.id !== 'string') return null;
  if (!SOURCE_TYPE_RE.test(rec.type) || !UUID_RE.test(rec.id)) return null;
  return { type: rec.type, id: rec.id };
}

function optionalLine(value: string | null, max: number): string | null {
  if (value === null) return null;
  const line = plainLine(value, max);
  return line === '' ? null : line;
}

export interface ReadOrgMcpTasksOptions {
  status: 'open' | McpTaskState;
  due: McpTaskDueFilter;
  limit: number;
  now?: Date | undefined;
}

export async function readOrgMcpTasksWithCounts(ctx: QueryContext, opts: ReadOrgMcpTasksOptions): Promise<McpTasksWithCounts> {
  const now = opts.now ?? new Date();
  const nowIso = now.toISOString();
  const todayBounds = vietnamDayBounds(vietnamToday(now));
  const todayStartIso = todayBounds.start.toISOString();
  const todayEndIso = todayBounds.end.toISOString();
  // Exact 7 Vietnam calendar days starting from today (days 0..6, excluding day 7 / the 8th calendar day).
  const upcomingEndIso = new Date(todayBounds.start.getTime() + MCP_TASKS_UPCOMING_DAYS * DAY_MS).toISOString();

  const states: readonly McpTaskState[] = opts.status === 'open' ? MCP_TASKS_OPEN_STATES : [opts.status];
  const notBriefing = sql<boolean>`t.kind IS DISTINCT FROM 'member_briefing'`;
  const dueFilter =
    opts.due === 'overdue'
      ? sql<boolean>`t.status NOT IN ('done', 'cancelled') AND t.due IS NOT NULL AND t.due < ${nowIso}::timestamptz`
      : opts.due === 'today'
        ? sql<boolean>`t.due IS NOT NULL AND t.due >= ${todayStartIso}::timestamptz AND t.due < ${todayEndIso}::timestamptz`
        : opts.due === 'upcoming'
          ? sql<boolean>`t.due IS NOT NULL AND t.due >= ${nowIso}::timestamptz AND t.due < ${upcomingEndIso}::timestamptz`
          : null;

  // Single SQL statement computes bounded rows plus snapshot-consistent total, overdue, and due-today counts.
  let listQuery = ctx.trx
    .selectFrom('ludy_kernel.task as t')
    .leftJoin('ludy_kernel.position as p', (join) =>
      join.onRef('p.org_id', '=', 't.org_id').onRef('p.id', '=', 't.assignee_position_id'),
    )
    .leftJoin('ludy_kernel.task as parent', (join) =>
      join.onRef('parent.org_id', '=', 't.org_id').onRef('parent.id', '=', 't.parent_task_id'),
    )
    .select([
      't.id',
      't.title',
      't.status',
      't.due',
      't.kind',
      't.assignee_position_id',
      'p.title as assignee_title',
      'parent.id as visible_parent_task_id',
      't.source_ref',
      't.created_at',
      't.updated_at',
      sql<number>`count(*) OVER ()::int`.as('total_count'),
      sql<number>`sum(CASE WHEN t.status NOT IN ('done', 'cancelled') AND t.due IS NOT NULL AND t.due < ${nowIso}::timestamptz THEN 1 ELSE 0 END) OVER ()::int`.as('overdue_count'),
      sql<number>`sum(CASE WHEN t.due IS NOT NULL AND t.due >= ${todayStartIso}::timestamptz AND t.due < ${todayEndIso}::timestamptz THEN 1 ELSE 0 END) OVER ()::int`.as('due_today_count'),
    ])
    .where('t.org_id', '=', ctx.orgId)
    .where('t.status', 'in', [...states])
    .where(notBriefing);

  if (dueFilter) {
    listQuery = listQuery.where(dueFilter);
  }

  const rows = await listQuery
    .orderBy(sql`t.due ASC NULLS LAST`)
    .orderBy('t.updated_at', 'desc')
    .orderBy('t.id', 'desc')
    .limit(opts.limit)
    .execute();

  const total = rows[0]?.total_count ?? 0;
  const overdueCount = rows[0]?.overdue_count ?? 0;
  const dueTodayCount = rows[0]?.due_today_count ?? 0;

  const tasks: McpTaskRow[] = rows.map((r) => ({
    id: r.id,
    title: plainLine(r.title, MCP_TASKS_TITLE_MAX),
    state: r.status as McpTaskState,
    dueDate: r.due === null ? null : r.due.toISOString(),
    overdue: OPEN_STATE_SET.has(r.status) && r.due !== null && r.due.getTime() < now.getTime(),
    kind: plainLine(r.kind, 40),
    assigneePositionId: r.assignee_position_id,
    assigneeTitle: optionalLine(r.assignee_title, SEAT_TITLE_MAX),
    parentTaskId: r.visible_parent_task_id,
    sourceLink: safeSourceLink(r.source_ref),
    path: `/tasks/${r.id}`,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  }));

  return {
    result: {
      tasks,
      total,
      truncated: total > tasks.length,
      tainted: true,
    },
    overdueCount,
    dueTodayCount,
  };
}

export async function readOrgMcpTasks(ctx: QueryContext, opts: ReadOrgMcpTasksOptions): Promise<McpTasks> {
  return (await readOrgMcpTasksWithCounts(ctx, opts)).result;
}

export const mcpTasks = defineQuery({
  name: 'kernel.mcp.tasks',
  input: zMcpTasksInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input: McpTasksInput): Promise<McpTasks> => {
    requireMcpGrant(ctx, { companyOnly: true });
    return readOrgMcpTasks(ctx, {
      status: input.status,
      due: input.due,
      limit: input.limit,
    });
  },
});

export const mcpTaskQueries = [mcpTasks];
