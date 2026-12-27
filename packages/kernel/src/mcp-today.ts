// SPDX-License-Identifier: AGPL-3.0-only
// `ludy_today` (#13268, ADR-0051 decision 2): self-contained company-grant Today summary read for Vy.
// Combines cross-app signals (same logic as `kernel.mcp.signals`), bounded counts and highlights of pending org
// Approval Inbox proposals (`ludy_kernel.proposal`), open org/standalone tasks (`ludy_kernel.task`, due/overdue),
// and waiting Inbox conversations (`ludy_kernel.conversation` with status `new`).
// Must NOT delegate to `kernel.today`, whose 15 module queries do not declare `mcp: { scope: 'ludy.read' }`.
//
// Privacy review. Strictly gated to owner/admin company MCP grants holding `ludy.read` (refuses member-bound grants
// and browser sessions). Runs in the sealed `mcp_company` context where Postgres RLS enforces tenant isolation,
// `le_scope`, `private_project_scope`, `briefing_sealed_closed`, and `conversation_scope_read`.
// Strips raw proposal payloads and approver/decider user IDs, strips task descriptions/checklists/user IDs,
// explicitly filters `t.kind IS DISTINCT FROM 'member_briefing'`, and strips conversation bodies, internal notes,
// drafts, and raw external account IDs. Every text field is scrubbed via `plainLine` and marked `tainted: true`.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  MCP_TASKS_OPEN_STATES,
  plainLine,
  vietnamDayBounds,
  vietnamToday,
  zMcpTodayInput,
  type McpTodayInput,
} from '@ludy/kernel-contract';
import { defineQuery, requireMcpGrant } from '@ludy/kernel-runtime';
import { readOrgMcpProposals, type McpProposalRow } from './mcp-proposals.ts';
import { runMcpSignals, type McpSignals } from './mcp-signals.ts';
import { readOrgMcpTasks, type McpTaskRow } from './mcp-tasks.ts';

const GRANTORS: readonly MemberRole[] = ['owner', 'admin'];
const NAME_MAX = 200;

export interface McpTodayCounts {
  pendingProposals: number;
  openTasks: number;
  overdueTasks: number;
  dueTodayTasks: number;
  waitingConversations: number;
  signals: number;
}

export interface McpTodayConversation {
  id: string;
  kind: string;
  provider: string;
  channelName: string;
  contactName: string | null;
  subject: string | null;
  lastInboundAt: string | null;
  replyWindowUntil: string | null;
  path: string;
}

export interface McpToday {
  date: string;
  counts: McpTodayCounts;
  proposals: McpProposalRow[];
  tasks: McpTaskRow[];
  conversations: McpTodayConversation[];
  signals: McpSignals;
  tainted: true;
}

function optionalLine(value: string | null, max: number): string | null {
  if (value === null) return null;
  const line = plainLine(value, max);
  return line === '' ? null : line;
}

export const mcpToday = defineQuery({
  name: 'kernel.mcp.today',
  input: zMcpTodayInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input: McpTodayInput): Promise<McpToday> => {
    requireMcpGrant(ctx, { companyOnly: true });
    const now = new Date();
    const today = vietnamToday(now);
    const todayBounds = vietnamDayBounds(today);
    const nowIso = now.toISOString();
    const todayStartIso = todayBounds.start.toISOString();
    const todayEndIso = todayBounds.end.toISOString();

    // Single primary-key tenant lookup shared with proposal filtering.
    const tenant = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['apps_off', 'base_currency'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    const appsOff = tenant?.apps_off ?? [];
    const baseCurrency = tenant?.base_currency ?? 'VND';

    // 1. Pending Approval Inbox proposals (excluding switched-off apps, raw payloads and approver IDs stripped).
    const proposalSlice = await readOrgMcpProposals(ctx, {
      status: 'pending',
      limit: input.limit,
      appsOff,
      baseCurrency,
    });

    // 2. Open org-visible and standalone tasks (private-project tasks & member_briefing excluded).
    const taskSlice = await readOrgMcpTasks(ctx, {
      status: 'open',
      due: 'all',
      limit: input.limit,
      now,
    });
    const taskCountsRow = await ctx.trx
      .selectFrom('ludy_kernel.task as t')
      .select([
        sql<number>`count(*) FILTER (WHERE t.due IS NOT NULL AND t.due < ${nowIso}::timestamptz)::int`.as('overdue'),
        sql<number>`count(*) FILTER (WHERE t.due IS NOT NULL AND t.due >= ${todayStartIso}::timestamptz AND t.due < ${todayEndIso}::timestamptz)::int`.as('due_today'),
      ])
      .where('t.org_id', '=', ctx.orgId)
      .where('t.status', 'in', [...MCP_TASKS_OPEN_STATES])
      .where(sql<boolean>`t.kind IS DISTINCT FROM 'member_briefing'`)
      .executeTakeFirstOrThrow();
    const overdueTasks = taskCountsRow.overdue;
    const dueTodayTasks = taskCountsRow.due_today;

    // 3. Waiting Inbox conversations (status = 'new', metadata summary only: zero bodies, notes, or drafts).
    const convCountRow = await sql<{ n: number }>`
      SELECT count(*)::int AS n
      FROM ludy_kernel.conversation c
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND c.status = 'new'
    `.execute(ctx.trx);
    const waitingConversations = convCountRow.rows[0]?.n ?? 0;

    const convRows = await sql<{
      id: string;
      kind: string;
      provider: string;
      channel_name: string;
      party_name: string | null;
      identity_name: string | null;
      subject: string | null;
      last_inbound_at: Date | null;
      reply_window_until: Date | null;
    }>`
      SELECT
        c.id,
        c.kind,
        ch.provider,
        ch.display_name AS channel_name,
        p.name AS party_name,
        i.display_name AS identity_name,
        c.subject,
        c.last_inbound_at,
        c.reply_window_until
      FROM ludy_kernel.conversation c
      JOIN ludy_kernel.channel_connection ch ON ch.org_id = c.org_id AND ch.id = c.channel_connection_id
      LEFT JOIN ludy_kernel.conversation_identity i ON i.org_id = c.org_id AND i.id = c.identity_id
      LEFT JOIN ludy_kernel.party p ON p.org_id = c.org_id AND p.id = c.party_id
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND c.status = 'new'
      ORDER BY c.last_inbound_at DESC NULLS LAST, c.last_message_at DESC NULLS LAST, c.id DESC
      LIMIT ${input.limit}
    `.execute(ctx.trx);

    const conversations: McpTodayConversation[] = convRows.rows.map((r) => ({
      id: r.id,
      kind: plainLine(r.kind, 40),
      provider: plainLine(r.provider, 40),
      channelName: plainLine(r.channel_name, NAME_MAX),
      contactName: optionalLine(r.party_name ?? r.identity_name, NAME_MAX),
      subject: optionalLine(r.subject, NAME_MAX),
      lastInboundAt: r.last_inbound_at === null ? null : r.last_inbound_at.toISOString(),
      replyWindowUntil: r.reply_window_until === null ? null : r.reply_window_until.toISOString(),
      path: `/social/inbox?c=${r.id}`,
    }));

    // 4. Cross-app signals using the exact same rules as `kernel.mcp.signals`.
    const signals = await runMcpSignals(ctx);

    return {
      date: today,
      counts: {
        pendingProposals: proposalSlice.total,
        openTasks: taskSlice.total,
        overdueTasks,
        dueTodayTasks,
        waitingConversations,
        signals: signals.items.length,
      },
      proposals: proposalSlice.proposals,
      tasks: taskSlice.tasks,
      conversations,
      signals,
      tainted: true,
    };
  },
});

export const mcpTodayQueries = [mcpToday];
