// SPDX-License-Identifier: AGPL-3.0-only
// Create-only MCP draft note write port (#6826; owner decision 2026-12-06; Projects & Notes PO cross-line approval).
// Scope `ludy.notes.draft_write` runs exclusively in the sealed `mcp_notes_draft_write` write context (R1, internal, owners/admins):
// - creates a brand-new unpublished AI-marked draft note (`visibility = 'private'`, `tainted = true`, `actor_origin = 'mcp'`, `ai_coworker = 'uy'`)
//   for the consenting owner/admin (`author_user_id = grantor`), deduplicated per `(org_id, mcp_dedupe_key)` so retried `schedule.due` wakes
//   never create duplicate monthly reports;
// - never edits, overwrites, deletes, or publishes any existing note (human or AI), never touches personal/member-private notes or `notes.todos.*`,
//   and refuses read-only, member-bound, and non-MCP callers;
// - audit facts pass title/body/tags through `auditValue` so note text never enters the WORM audit log (ADR-0037).
import { auditValue, mcpMonthlyReportDedupeKey, zMcpNoteDraftCreate, type McpNoteDraftCreated } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand } from '@ludy/kernel-runtime';
import { notesManifest } from './manifest.ts';

const GRANTORS: readonly MemberRole[] = ['owner', 'admin'];
const SCOPE = 'ludy.notes.draft_write' as const;
const NOTE = notesManifest.tables.ludy_notes.note;

export const mcpNoteDraftCreate = defineCommand({
  name: 'notes.mcp.draft_create',
  input: zMcpNoteDraftCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: GRANTORS,
  mcp: { scope: SCOPE },
  handler: async (ctx, input): Promise<McpNoteDraftCreated> => {
    if (ctx.actor.type !== 'user' || !ctx.actor.mcp || ctx.actor.mcp.kind === 'member' || !ctx.actor.mcp.scopes.includes(SCOPE)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty có quyền soạn bản nháp ghi chú mới dùng được lệnh này', { rule: 'mcp_scope' });
    }
    const dedupeKey = mcpMonthlyReportDedupeKey(input.reportMonth, input.coworker);
    const inserted = await ctx.trx
      .insertInto('ludy_notes.note')
      .values({
        org_id: ctx.orgId,
        author_user_id: ctx.actor.userId,
        visibility: 'private',
        title: input.title,
        body: input.body,
        tags: input.tags,
        pinned: false,
        tainted: true,
        revision: 1,
        actor_origin: 'mcp',
        ai_coworker: input.coworker,
        mcp_dedupe_key: dedupeKey,
      })
      .onConflict((oc) =>
        oc
          .columns(['org_id', 'mcp_dedupe_key'])
          .where('mcp_dedupe_key', 'is not', null)
          .where('deleted_at', 'is', null)
          .doNothing(),
      )
      .returning(['id', 'revision'])
      .executeTakeFirst();

    if (inserted) {
      ctx.audit({
        reportMonth: input.reportMonth,
        coworker: input.coworker,
        dedupeKey,
        created: true,
        visibility: 'private',
        tainted: true,
        title: auditValue(NOTE, 'title', input.title),
        body: auditValue(NOTE, 'body', input.body),
        tags: auditValue(NOTE, 'tags', input.tags.length > 0 ? input.tags : null),
      });
      return {
        noteId: inserted.id,
        revision: inserted.revision,
        created: true,
        reportMonth: input.reportMonth,
        dedupeKey,
      };
    }

    // Idempotent retry: only visible under `note_read` if created by this same grant and still tainted.
    // If another grant created the draft or a human already edited/published it, returns noteId: null without reading it.
    const existing = await ctx.trx
      .selectFrom('ludy_notes.note')
      .select(['id', 'revision'])
      .where('org_id', '=', ctx.orgId)
      .where('mcp_dedupe_key', '=', dedupeKey)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();

    ctx.audit({
      reportMonth: input.reportMonth,
      coworker: input.coworker,
      dedupeKey,
      created: false,
      duplicate: true,
    });
    return {
      noteId: existing?.id ?? null,
      revision: existing?.revision ?? null,
      created: false,
      reportMonth: input.reportMonth,
      dedupeKey,
    };
  },
});

export const mcpNotesCommands = [mcpNoteDraftCreate];
