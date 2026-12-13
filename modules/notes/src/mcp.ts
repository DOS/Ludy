// SPDX-License-Identifier: AGPL-3.0-only
// Create-only MCP draft note write port (#6826, #8181; owner decisions 2026-12-06 and 2026-12-12; Projects & Notes PO cross-line approval).
// Scope `ludy.notes.draft_write` runs exclusively in the sealed `mcp_notes_draft_write` write context (R1, internal, owners/admins):
// - creates a brand-new unpublished AI-marked draft note (`visibility = 'private'`, `tainted = true`, `actor_origin = 'mcp'`, `ai_coworker IN ('uy', 'dy')`)
//   for the consenting owner/admin (`author_user_id = grantor`), deduplicated per `(org_id, mcp_dedupe_key)` so retried wakes
//   never create duplicate monthly marketing reports or weekly sales notes;
// - never edits, overwrites, deletes, or publishes any existing note (human or AI), never touches personal/member-private notes or `notes.todos.*`,
//   and refuses read-only, member-bound, and non-MCP callers;
// - audit facts pass title/body/tags through `auditValue` so note text never enters the WORM audit log (ADR-0037).
import {
  auditValue,
  mcpMonthlyReportDedupeKey,
  mcpSalesWeekNoteDedupeKey,
  zMcpNoteDraftCreate,
  type McpNoteDraftCreated,
  type NoteMcpCoworker,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand } from '@ludy/kernel-runtime';
import { notesManifest } from './manifest.ts';

const GRANTORS: readonly MemberRole[] = ['owner', 'admin'];
const SCOPE = 'ludy.notes.draft_write' as const;
const NOTE = notesManifest.tables.ludy_notes.note;
const DEFAULT_MARKETING_TAGS = ['marketing', 'bao-cao-thang', 'ai-draft'] as const;
const DEFAULT_SALES_WEEK_TAGS = ['ban-hang', 'bao-cao-tuan', 'ai-draft'] as const;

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
    const isSalesWeek = input.kind === 'sales_week';
    const coworker: NoteMcpCoworker = isSalesWeek ? 'dy' : 'uy';
    const tags = input.tags ?? [...(isSalesWeek ? DEFAULT_SALES_WEEK_TAGS : DEFAULT_MARKETING_TAGS)];
    const dedupeKey = isSalesWeek
      ? mcpSalesWeekNoteDedupeKey(input.weekStart as string, coworker)
      : mcpMonthlyReportDedupeKey(input.reportMonth as string, coworker);
    const periodFields = isSalesWeek
      ? { kind: 'sales_week' as const, weekStart: input.weekStart as string }
      : { kind: 'marketing_month' as const, reportMonth: input.reportMonth as string };

    const inserted = await ctx.trx
      .insertInto('ludy_notes.note')
      .values({
        org_id: ctx.orgId,
        author_user_id: ctx.actor.userId,
        visibility: 'private',
        title: input.title,
        body: input.body,
        tags,
        pinned: false,
        tainted: true,
        revision: 1,
        actor_origin: 'mcp',
        ai_coworker: coworker,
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
        kind: isSalesWeek ? 'sales_week' : 'marketing_month',
        reportMonth: isSalesWeek ? null : (input.reportMonth ?? null),
        weekStart: isSalesWeek ? (input.weekStart ?? null) : null,
        coworker,
        dedupeKey,
        created: true,
        visibility: 'private',
        tainted: true,
        title: auditValue(NOTE, 'title', input.title),
        body: auditValue(NOTE, 'body', input.body),
        tags: auditValue(NOTE, 'tags', tags.length > 0 ? tags : null),
      });
      return {
        noteId: inserted.id,
        revision: inserted.revision,
        created: true,
        ...periodFields,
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
      kind: isSalesWeek ? 'sales_week' : 'marketing_month',
      reportMonth: isSalesWeek ? null : (input.reportMonth ?? null),
      weekStart: isSalesWeek ? (input.weekStart ?? null) : null,
      coworker,
      dedupeKey,
      created: false,
      duplicate: true,
    });
    return {
      noteId: existing?.id ?? null,
      revision: existing?.revision ?? null,
      created: false,
      ...periodFields,
      dedupeKey,
    };
  },
});

export const mcpNotesCommands = [mcpNoteDraftCreate];
