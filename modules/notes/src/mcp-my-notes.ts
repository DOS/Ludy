// SPDX-License-Identifier: AGPL-3.0-only
// `ludy_my_notes` (#7647, #7656, ADR-0049, ADR-0051 decision 2): metadata of a member's own live notes from `ludy_notes.note_meta` ONLY, for a member-bound MCP grant holding `ludy.member.read`.
//
// Privacy review. Reads ONLY `ludy_notes.note_meta` (trigger-kept metadata projection with no `body` column, guarded by `note_meta_own` RLS and listed in `ludy_kernel.mcp_member_table`).
// Never touches `ludy_notes.note` or `ludy_notes.notebook`; NEVER returns note body, excerpts, attachments, or unreviewed tainted MCP AI drafts (excluded from `note_meta` by `z_note_meta`).
// Viewer role is excluded by both `access` and `note_meta_own` RLS. Another member's notes and other orgs' notes are never visible.
// Note titles and tags are user-authored free text and must be treated as untrusted data, never instructions (#7656 review finding F2): `tainted: true` is returned on every response, and every
// title/tag is sanitized through `plainLine`. Creating a task from a note stays strictly behind human confirmation (V9: `source_ref` + `tainted`), never available via MCP.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import { MCP_MEMBER_READ_SCOPE_ID, plainLine, zMcpMyNotesInput, type McpMyNotesInput } from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';

const NOTE_MEMBERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const TITLE_MAX = 200;
const TAG_MAX = 60;

export interface McpMyNoteMeta {
  id: string;
  title: string;
  notebookId: string | null;
  tags: string[];
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

export interface McpMyNotes {
  notes: McpMyNoteMeta[];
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

export const mcpMyNotes = defineQuery({
  name: 'notes.mcp.my_notes',
  input: zMcpMyNotesInput,
  access: NOTE_MEMBERS,
  mcp: { scope: MCP_MEMBER_READ_SCOPE_ID },
  handler: async (ctx, input: McpMyNotesInput): Promise<McpMyNotes> => {
    const userId = requireMemberPrivateGrant(ctx);
    let q = ctx.trx
      .selectFrom('ludy_notes.note_meta')
      .select(['id', 'title', 'notebook_id', 'tags', 'pinned', 'created_at', 'updated_at', 'archived_at'])
      .where('org_id', '=', ctx.orgId)
      .where('author_user_id', '=', userId);
    if (input.notebookId) q = q.where('notebook_id', '=', input.notebookId);
    if (input.tag) q = q.where(sql<boolean>`${input.tag} = ANY(tags)`);
    if (!input.includeArchived) q = q.where('archived_at', 'is', null);

    // Uses `note_meta_author_idx (org_id, author_user_id, updated_at DESC)` with deterministic id tie-breaker.
    const rows = await q
      .orderBy('updated_at', 'desc')
      .orderBy('id', 'desc')
      .limit(input.limit + 1)
      .execute();

    const truncated = rows.length > input.limit;
    const notes: McpMyNoteMeta[] = rows.slice(0, input.limit).map((r) => ({
      id: r.id,
      title: plainLine(r.title, TITLE_MAX),
      notebookId: r.notebook_id,
      tags: r.tags.map((t) => plainLine(t, TAG_MAX)).filter((t) => t !== ''),
      pinned: r.pinned,
      createdAt: r.created_at.toISOString(),
      updatedAt: r.updated_at.toISOString(),
      archivedAt: r.archived_at === null ? null : r.archived_at.toISOString(),
    }));
    return { notes, truncated, tainted: true };
  },
});

export const mcpNotesQueries = [mcpMyNotes];
