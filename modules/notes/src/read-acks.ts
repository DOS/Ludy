// SPDX-License-Identifier: AGPL-3.0-only
// SOP read-receipts & governance enrichment commands and queries (Wave 19B Slice 2, Refs #8778, Refs #8774).
// Tracks per-member monotonic acknowledged_revision on active shared ('org') SOP notes,
// exposes manager/author member breakdown vs member-scoped summary, and provides batched governance counts.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  NOTE_GOVERNANCE_LIST_LIMIT,
  zNoteSopAckSummaryInput,
  zNoteSopAcknowledgeInput,
  zNoteSopGovernanceListInput,
  type NoteSopAckMemberItem,
  type NoteSopAckStatus,
  type NoteSopAckSummary,
  type NoteSopAcknowledged,
  type NoteSopGovernanceAckStatus,
  type NoteSopGovernanceItem,
  type NoteSopMyAck,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { lockNote, lockNotesEraseShared } from './locks.ts';
import { hasWholeOrgScope } from './notes.ts';

const WRITERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const ELIGIBLE_ACK_ROLES: readonly MemberRole[] = ['owner', 'admin', 'member'];
const ACK_MEMBERS_LIMIT = 500;

const STATUS_SORT_ORDER: Record<NoteSopAckStatus, number> = {
  pending: 0,
  outdated: 1,
  current: 2,
};

function requireHumanUser(ctx: Pick<CommandContext, 'actor'>): string {
  if (ctx.actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên mới thực hiện được thao tác xác nhận đã đọc SOP');
  }
  return ctx.actor.userId;
}

async function requireWholeOrg(trx: QueryContext['trx']): Promise<void> {
  if (!(await hasWholeOrgScope(trx))) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên có phạm vi toàn tổ chức mới xác nhận đã đọc SOP dùng chung');
  }
}

async function loadMemberNames(
  trx: QueryContext['trx'],
  ids: readonly string[],
): Promise<Map<string, string | null>> {
  const unique = [...new Set(ids)];
  const map = new Map<string, string | null>();
  if (unique.length === 0) return map;
  const { rows } = await sql<{ user_id: string; email: string; display_name: string | null }>`
    SELECT user_id, email, display_name
      FROM ludy_kernel.member_profiles(${unique}::uuid[])`.execute(trx);
  for (const row of rows) {
    const name = row.display_name?.trim() || row.email?.trim() || null;
    map.set(row.user_id, name);
  }
  return map;
}

function rethrowAckConstraintError(err: unknown): never {
  const pgErr = err as { code?: string; message?: string } | null;
  if (pgErr?.code === '23514' && pgErr.message?.includes('NOTE_SOP_ACTIVE_ORG_ONLY')) {
    throw new DomainError('NOTE_SOP_ACTIVE_ORG_ONLY', 422, 'Chỉ quy trình SOP dùng chung đang hiệu lực mới ghi nhận xác nhận đã đọc');
  }
  if (pgErr?.code === '23514' && pgErr.message?.includes('NOTE_SOP_ACK_REVISION_INVALID')) {
    throw new DomainError('NOTE_SOP_ACK_REVISION_INVALID', 422, 'Phiên bản xác nhận không hợp lệ');
  }
  if (pgErr?.code === '23514' && pgErr.message?.includes('NOTE_SOP_ACK_REVISION_MONOTONIC')) {
    throw new DomainError('NOTE_SOP_ACK_REVISION_MONOTONIC', 422, 'Phiên bản xác nhận không thể nhỏ hơn phiên bản đã xác nhận trước đó');
  }
  throw err;
}

export const noteSopAcknowledge = defineCommand({
  name: 'notes.sop.acknowledge',
  input: zNoteSopAcknowledgeInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'notes.note', id: input.noteId }),
  handler: async (ctx, input): Promise<NoteSopAcknowledged> => {
    const userId = requireHumanUser(ctx);
    await requireWholeOrg(ctx.trx);
    await lockNotesEraseShared(ctx);
    await lockNote(ctx, input.noteId, true);

    const note = await ctx.trx
      .selectFrom('ludy_notes.note')
      .select(['id', 'visibility', 'doc_kind', 'sop_status', 'deleted_at', 'revision'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.noteId)
      .executeTakeFirst();
    if (!note) {
      throw new DomainError('NOTE_NOT_FOUND', 404, 'Không tìm thấy ghi chú này');
    }
    if (note.visibility !== 'org' || note.doc_kind !== 'sop' || note.sop_status !== 'active' || note.deleted_at !== null) {
      throw new DomainError('NOTE_SOP_ACTIVE_ORG_ONLY', 422, 'Chỉ quy trình SOP dùng chung đang hiệu lực mới ghi nhận xác nhận đã đọc');
    }
    if (input.revision !== undefined) {
      if (input.revision > note.revision) {
        throw new DomainError('NOTE_SOP_ACK_REVISION_INVALID', 422, 'Phiên bản xác nhận vượt quá phiên bản hiện tại của SOP');
      }
      if (input.revision < note.revision) {
        throw new DomainError('NOTE_REVISION_CONFLICT', 409, 'Quy trình SOP đã có phiên bản mới hơn; hãy đọc lại trước khi xác nhận');
      }
    }

    let upserted: { note_id: string; acknowledged_revision: number; acknowledged_at: Date };
    try {
      upserted = await ctx.trx
        .insertInto('ludy_notes.note_read_ack')
        .values({
          org_id: ctx.orgId,
          note_id: note.id,
          user_id: userId,
          acknowledged_revision: note.revision,
          acknowledged_at: ctx.now,
        })
        .onConflict((oc) =>
          oc.columns(['org_id', 'note_id', 'user_id']).doUpdateSet({
            acknowledged_revision: sql<number>`GREATEST(ludy_notes.note_read_ack.acknowledged_revision, EXCLUDED.acknowledged_revision)`,
            acknowledged_at: ctx.now,
          }),
        )
        .returning(['note_id', 'acknowledged_revision', 'acknowledged_at'])
        .executeTakeFirstOrThrow();
    } catch (err) {
      rethrowAckConstraintError(err);
    }

    ctx.audit({
      noteId: upserted.note_id,
      acknowledgedRevision: upserted.acknowledged_revision,
    });
    await ctx.emit('notes.sop.acknowledged', {
      noteId: upserted.note_id,
      acknowledgedRevision: upserted.acknowledged_revision,
    });

    return {
      noteId: upserted.note_id,
      acknowledgedRevision: upserted.acknowledged_revision,
      acknowledgedAt: new Date(upserted.acknowledged_at).toISOString(),
    };
  },
});

export const noteSopAckSummary = defineQuery({
  name: 'notes.sop.ack_summary',
  input: zNoteSopAckSummaryInput,
  access: WRITERS,
  handler: async (ctx, input): Promise<NoteSopAckSummary> => {
    const userId = requireHumanUser(ctx);
    const wholeOrg = await hasWholeOrgScope(ctx.trx);

    const note = await ctx.trx
      .selectFrom('ludy_notes.note')
      .select(['id', 'author_user_id', 'visibility', 'doc_kind', 'sop_status', 'deleted_at', 'revision'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.noteId)
      .executeTakeFirst();
    if (!note) {
      throw new DomainError('NOTE_NOT_FOUND', 404, 'Không tìm thấy ghi chú này');
    }
    if (note.visibility !== 'org' || note.doc_kind !== 'sop' || note.deleted_at !== null) {
      throw new DomainError('NOTE_SOP_ORG_ONLY', 422, 'Chỉ quy trình SOP dùng chung chưa xóa mới có thống kê xác nhận đã đọc');
    }

    const eligibleMembers = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select(['user_id', 'role'])
      .where('org_id', '=', ctx.orgId)
      .where('role', 'in', [...ELIGIBLE_ACK_ROLES])
      .orderBy('created_at', 'asc')
      .orderBy('user_id', 'asc')
      .limit(ACK_MEMBERS_LIMIT)
      .execute();

    const eligibleUserIds = eligibleMembers.map((m) => m.user_id);
    const ackRows =
      eligibleUserIds.length === 0
        ? []
        : await ctx.trx
            .selectFrom('ludy_notes.note_read_ack')
            .select(['user_id', 'acknowledged_revision', 'acknowledged_at'])
            .where('org_id', '=', ctx.orgId)
            .where('note_id', '=', note.id)
            .where('user_id', 'in', eligibleUserIds)
            .limit(ACK_MEMBERS_LIMIT)
            .execute();

    const ackByUser = new Map<string, { revision: number; at: string }>();
    for (const row of ackRows) {
      ackByUser.set(row.user_id, {
        revision: row.acknowledged_revision,
        at: new Date(row.acknowledged_at).toISOString(),
      });
    }

    let acknowledgedCurrentCount = 0;
    let acknowledgedOutdatedCount = 0;
    let pendingCount = 0;
    let callerEligible = false;

    for (const member of eligibleMembers) {
      if (member.user_id === userId) callerEligible = true;
      const ack = ackByUser.get(member.user_id);
      if (!ack) {
        pendingCount += 1;
      } else if (ack.revision >= note.revision) {
        acknowledgedCurrentCount += 1;
      } else {
        acknowledgedOutdatedCount += 1;
      }
    }

    const callerAck = ackByUser.get(userId);
    let myAck: NoteSopMyAck | null = null;
    if (callerAck) {
      myAck = {
        acknowledgedRevision: callerAck.revision,
        acknowledgedAt: callerAck.at,
        status: callerAck.revision >= note.revision ? 'current' : 'outdated',
      };
    } else if (callerEligible) {
      myAck = {
        acknowledgedRevision: null,
        acknowledgedAt: null,
        status: 'pending',
      };
    }

    const canSeeBreakdown =
      note.author_user_id === userId ||
      ((ctx.role === 'owner' || ctx.role === 'admin') && wholeOrg);

    let members: NoteSopAckMemberItem[] | undefined;
    if (canSeeBreakdown) {
      const names = await loadMemberNames(
        ctx.trx,
        eligibleMembers.map((m) => m.user_id),
      );
      members = eligibleMembers
        .map((m): NoteSopAckMemberItem => {
          const ack = ackByUser.get(m.user_id);
          const status: NoteSopAckStatus = !ack
            ? 'pending'
            : ack.revision >= note.revision
              ? 'current'
              : 'outdated';
          return {
            userId: m.user_id,
            name: names.get(m.user_id) ?? null,
            role: m.role,
            status,
            acknowledgedRevision: ack ? ack.revision : null,
            acknowledgedAt: ack ? ack.at : null,
          };
        })
        .sort((a, b) => {
          const statusDiff = STATUS_SORT_ORDER[a.status] - STATUS_SORT_ORDER[b.status];
          if (statusDiff !== 0) return statusDiff;
          const nameA = (a.name ?? '').toLowerCase();
          const nameB = (b.name ?? '').toLowerCase();
          if (nameA !== nameB) return nameA < nameB ? -1 : 1;
          return a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0;
        });
    }

    return {
      noteId: note.id,
      currentRevision: note.revision,
      totalMembers: eligibleMembers.length,
      acknowledgedCurrentCount,
      acknowledgedOutdatedCount,
      pendingCount,
      myAck,
      ...(members !== undefined ? { members } : {}),
    };
  },
});

export const noteSopGovernanceList = defineQuery({
  name: 'notes.sop.governance_list',
  input: zNoteSopGovernanceListInput,
  access: WRITERS,
  handler: async (ctx, input): Promise<NoteSopGovernanceItem[]> => {
    if (ctx.actor.type !== 'user') return [];
    const userId = ctx.actor.userId;

    if (input.noteIds !== undefined && input.noteIds.length === 0) return [];

    let notesQuery = ctx.trx
      .selectFrom('ludy_notes.note')
      .select(['id', 'doc_kind', 'sop_status', 'revision'])
      .where('org_id', '=', ctx.orgId)
      .where('visibility', '=', 'org')
      .where('deleted_at', 'is', null);

    if (input.noteIds !== undefined) {
      notesQuery = notesQuery.where('id', 'in', [...new Set(input.noteIds)]);
    }

    const notes = await notesQuery
      .orderBy('updated_at', 'desc')
      .orderBy('id', 'desc')
      .limit(NOTE_GOVERNANCE_LIST_LIMIT)
      .execute();

    if (notes.length === 0) return [];

    const noteIds = notes.map((n) => n.id);

    const memberCountRow = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select(sql<number>`count(*)::int`.as('count'))
      .where('org_id', '=', ctx.orgId)
      .where('role', 'in', [...ELIGIBLE_ACK_ROLES])
      .executeTakeFirst();
    const totalMembers = memberCountRow?.count ?? 0;

    const { rows: ackAggRows } = await sql<{
      note_id: string;
      current_count: number;
      outdated_count: number;
      my_ack_revision: number | null;
    }>`
      SELECT a.note_id,
             COUNT(*) FILTER (WHERE a.acknowledged_revision >= n.revision)::int AS current_count,
             COUNT(*) FILTER (WHERE a.acknowledged_revision < n.revision)::int AS outdated_count,
             MAX(CASE WHEN a.user_id = ${userId}::uuid THEN a.acknowledged_revision END)::int AS my_ack_revision
        FROM ludy_notes.note_read_ack a
        JOIN ludy_notes.note n
          ON n.org_id = a.org_id AND n.id = a.note_id
        JOIN ludy_kernel.tenant_member m
          ON m.org_id = a.org_id AND m.user_id = a.user_id AND m.role IN ('owner', 'admin', 'member')
       WHERE a.org_id = ${ctx.orgId}::uuid
         AND a.note_id = ANY(${noteIds}::uuid[])
       GROUP BY a.note_id`.execute(ctx.trx);

    const ackByNote = new Map(ackAggRows.map((r) => [r.note_id, r]));

    const { rows: commentAggRows } = await sql<{
      note_id: string;
      open_count: number;
      resolved_count: number;
    }>`
      SELECT c.note_id,
             COUNT(*) FILTER (WHERE c.resolved_at IS NULL)::int AS open_count,
             COUNT(*) FILTER (WHERE c.resolved_at IS NOT NULL)::int AS resolved_count
        FROM ludy_notes.note_comment c
       WHERE c.org_id = ${ctx.orgId}::uuid
         AND c.note_id = ANY(${noteIds}::uuid[])
         AND c.parent_comment_id IS NULL
       GROUP BY c.note_id`.execute(ctx.trx);

    const commentByNote = new Map(commentAggRows.map((r) => [r.note_id, r]));

    return notes.map((n): NoteSopGovernanceItem => {
      const isSop = n.doc_kind === 'sop';
      const isActiveSop = isSop && n.sop_status === 'active';
      const ack = ackByNote.get(n.id);
      const comments = commentByNote.get(n.id);

      let myAckStatus: NoteSopGovernanceAckStatus = 'na';
      if (isActiveSop) {
        if (ack?.my_ack_revision === undefined || ack.my_ack_revision === null) {
          myAckStatus = 'pending';
        } else if (ack.my_ack_revision >= n.revision) {
          myAckStatus = 'current';
        } else {
          myAckStatus = 'outdated';
        }
      }

      return {
        noteId: n.id,
        ackCurrentCount: isSop ? (ack?.current_count ?? 0) : 0,
        ackOutdatedCount: isSop ? (ack?.outdated_count ?? 0) : 0,
        ackTotalMembers: isSop ? totalMembers : 0,
        myAckStatus,
        openCommentCount: comments?.open_count ?? 0,
        resolvedCommentCount: comments?.resolved_count ?? 0,
      };
    });
  },
});

export const readAckCommands = [noteSopAcknowledge] as const;
export const readAckQueries = [noteSopAckSummary, noteSopGovernanceList] as const;
