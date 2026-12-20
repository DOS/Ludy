// SPDX-License-Identifier: AGPL-3.0-only
// Onboarding SOP Packs commands and queries (Wave 34D Slice 1, Refs #10619).
// Whole-org owners/admins manage role-based packs of shared ('org') SOP notes and member assignments;
// completion progress is computed live against ludy_notes.note_read_ack (notes.sop.acknowledge).
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  SOP_ONBOARDING_PACKS_MAX,
  SOP_ONBOARDING_PACK_ITEMS_MAX,
  zSopOnboardingPackAssign,
  zSopOnboardingPackCreate,
  zSopOnboardingPackListInput,
  zSopOnboardingPackRef,
  zSopOnboardingPackUnassign,
  zSopOnboardingPackUpdate,
  type SopOnboardingAssigneeProgress,
  type SopOnboardingAssignmentItem,
  type SopOnboardingItemProgress,
  type SopOnboardingItemStatus,
  type SopOnboardingMyPendingPack,
  type SopOnboardingMyPendingResult,
  type SopOnboardingPackAssigned,
  type SopOnboardingPackDeleted,
  type SopOnboardingPackItem,
  type SopOnboardingPackItemInput,
  type SopOnboardingPackProgress,
  type SopOnboardingPackSummary,
  type SopOnboardingPackUnassigned,
  type SopOnboardingPackWritten,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { lockNotesEraseShared } from './locks.ts';
import { hasWholeOrgScope } from './notes.ts';
import { z } from 'zod';

const WRITERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];

function requireHumanUser(ctx: Pick<CommandContext, 'actor'>): string {
  if (ctx.actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên mới thao tác được với bộ SOP hội nhập');
  }
  return ctx.actor.userId;
}

async function requireWholeOrgManager(ctx: Pick<CommandContext, 'actor' | 'role' | 'trx'>): Promise<string> {
  const userId = requireHumanUser(ctx);
  if ((ctx.role !== 'owner' && ctx.role !== 'admin') || !(await hasWholeOrgScope(ctx.trx))) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên toàn tổ chức mới quản lý được bộ SOP hội nhập');
  }
  return userId;
}

async function lockOnboardingPacksOrg(ctx: Pick<CommandContext, 'trx' | 'orgId'>): Promise<void> {
  await lockNotesEraseShared(ctx);
  const lockKey = `notes.onboarding_pack:${ctx.orgId.toLowerCase()}`;
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${lockKey}, 0))`.execute(ctx.trx);
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toIsoNullable(value: Date | string | null): string | null {
  return value === null ? null : toIso(value);
}

function normalizeItemsInput(items: readonly SopOnboardingPackItemInput[] | undefined): Array<{ noteId: string; required: boolean }> {
  if (!items || items.length === 0) return [];
  const seen = new Set<string>();
  const out: Array<{ noteId: string; required: boolean }> = [];
  for (const item of items) {
    if (seen.has(item.noteId)) {
      throw new DomainError('SOP_ONBOARDING_ITEM_DUPLICATE', 422, 'Một quy trình SOP không thể xuất hiện hai lần trong cùng bộ hội nhập');
    }
    seen.add(item.noteId);
    out.push({ noteId: item.noteId, required: item.required ?? true });
  }
  if (out.length > SOP_ONBOARDING_PACK_ITEMS_MAX) {
    throw new DomainError('SOP_ONBOARDING_PACK_ITEMS_LIMIT', 422, 'Mỗi bộ SOP hội nhập chỉ chứa tối đa 50 quy trình');
  }
  return out;
}

async function validateSopNotes(
  trx: QueryContext['trx'],
  orgId: string,
  items: ReadonlyArray<{ noteId: string; required: boolean }>,
): Promise<void> {
  if (items.length === 0) return;
  const noteIds = items.map((i) => i.noteId);
  const notes = await trx
    .selectFrom('ludy_notes.note')
    .select(['id', 'visibility', 'doc_kind', 'sop_status', 'deleted_at'])
    .where('org_id', '=', orgId)
    .where('id', 'in', noteIds)
    .execute();
  const validIds = new Set(
    notes
      .filter((n) => n.visibility === 'org' && n.doc_kind === 'sop' && n.sop_status === 'active' && n.deleted_at === null)
      .map((n) => n.id),
  );
  for (const id of noteIds) {
    if (!validIds.has(id)) {
      throw new DomainError(
        'SOP_ONBOARDING_ITEM_SOP_ORG_ONLY',
        422,
        'Mọi mục trong bộ SOP hội nhập phải là quy trình SOP dùng chung đang hiệu lực và chưa bị xóa',
      );
    }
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

interface PackRow {
  id: string;
  title: string;
  description: string | null;
  role_label: string | null;
  active: boolean;
  created_by: string;
  updated_by: string;
  created_at: Date | string;
  updated_at: Date | string;
}

async function loadPackItemsByPack(
  trx: QueryContext['trx'],
  orgId: string,
  packIds: readonly string[],
): Promise<Map<string, SopOnboardingPackItem[]>> {
  const byPack = new Map<string, SopOnboardingPackItem[]>();
  if (packIds.length === 0) return byPack;
  const rows = await trx
    .selectFrom('ludy_notes.sop_onboarding_pack_item as i')
    .innerJoin('ludy_notes.note as n', (join) =>
      join
        .onRef('n.org_id', '=', 'i.org_id')
        .onRef('n.id', '=', 'i.note_id'),
    )
    .select([
      'i.id',
      'i.pack_id',
      'i.note_id',
      'i.position',
      'i.required',
      'n.title',
      'n.revision',
      'n.sop_status',
    ])
    .where('i.org_id', '=', orgId)
    .where('i.pack_id', 'in', [...packIds])
    .where('n.visibility', '=', 'org')
    .where('n.doc_kind', '=', 'sop')
    .where('n.sop_status', '=', 'active')
    .where('n.deleted_at', 'is', null)
    .orderBy('i.position', 'asc')
    .orderBy('i.id', 'asc')
    .execute();

  for (const r of rows) {
    const list = byPack.get(r.pack_id) ?? [];
    list.push({
      id: r.id,
      noteId: r.note_id,
      title: r.title,
      revision: r.revision,
      sopStatus: r.sop_status,
      position: r.position,
      required: Boolean(r.required),
    });
    byPack.set(r.pack_id, list);
  }
  return byPack;
}

async function loadAssigneeCountsByPack(
  trx: QueryContext['trx'],
  orgId: string,
  packIds: readonly string[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (packIds.length === 0) return counts;
  const rows = await trx
    .selectFrom('ludy_notes.sop_onboarding_assignment')
    .select(['pack_id', sql<number>`count(*)::int`.as('cnt')])
    .where('org_id', '=', orgId)
    .where('pack_id', 'in', [...packIds])
    .groupBy('pack_id')
    .execute();
  for (const r of rows) {
    counts.set(r.pack_id, Number(r.cnt ?? 0));
  }
  return counts;
}

function buildPackSummary(
  row: PackRow,
  items: SopOnboardingPackItem[],
  assigneeCount: number,
): SopOnboardingPackSummary {
  const requiredItemCount = items.filter((i) => i.required).length;
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    roleLabel: row.role_label,
    active: Boolean(row.active),
    itemCount: items.length,
    requiredItemCount,
    assigneeCount,
    items,
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

async function loadSinglePackSummary(
  trx: QueryContext['trx'],
  orgId: string,
  packId: string,
): Promise<SopOnboardingPackSummary> {
  const pack = await trx
    .selectFrom('ludy_notes.sop_onboarding_pack')
    .select(['id', 'title', 'description', 'role_label', 'active', 'created_by', 'updated_by', 'created_at', 'updated_at'])
    .where('org_id', '=', orgId)
    .where('id', '=', packId)
    .executeTakeFirst();
  if (!pack) {
    throw new DomainError('SOP_ONBOARDING_PACK_NOT_FOUND', 404, 'Không tìm thấy bộ SOP hội nhập này');
  }
  const [itemsByPack, countsByPack] = await Promise.all([
    loadPackItemsByPack(trx, orgId, [pack.id]),
    loadAssigneeCountsByPack(trx, orgId, [pack.id]),
  ]);
  return buildPackSummary(pack, itemsByPack.get(pack.id) ?? [], countsByPack.get(pack.id) ?? 0);
}

function computeItemsProgress(
  items: readonly SopOnboardingPackItem[],
  ackByNote: ReadonlyMap<string, { revision: number; at: string }>,
): {
  totalItems: number;
  requiredItems: number;
  acknowledgedCount: number;
  requiredAcknowledgedCount: number;
  outdatedCount: number;
  pendingCount: number;
  completed: boolean;
  items: SopOnboardingItemProgress[];
} {
  let acknowledgedCount = 0;
  let requiredItems = 0;
  let requiredAcknowledgedCount = 0;
  let outdatedCount = 0;
  let pendingCount = 0;
  const itemProgress: SopOnboardingItemProgress[] = items.map((item) => {
    if (item.required) requiredItems += 1;
    const ack = ackByNote.get(item.noteId);
    let status: SopOnboardingItemStatus;
    if (!ack) {
      status = 'pending';
      pendingCount += 1;
    } else if (ack.revision >= item.revision) {
      status = 'acknowledged';
      acknowledgedCount += 1;
      if (item.required) requiredAcknowledgedCount += 1;
    } else {
      status = 'outdated';
      outdatedCount += 1;
    }
    return {
      noteId: item.noteId,
      title: item.title,
      position: item.position,
      required: item.required,
      currentRevision: item.revision,
      acknowledgedRevision: ack ? ack.revision : null,
      acknowledgedAt: ack ? ack.at : null,
      status,
    };
  });

  return {
    totalItems: items.length,
    requiredItems,
    acknowledgedCount,
    requiredAcknowledgedCount,
    outdatedCount,
    pendingCount,
    completed: requiredAcknowledgedCount >= requiredItems,
    items: itemProgress,
  };
}

function rethrowPackConstraintError(err: unknown): never {
  const pgErr = err as { code?: string; message?: string } | null;
  if (pgErr?.code === '23514' && pgErr.message?.includes('SOP_ONBOARDING_ITEM_SOP_ORG_ONLY')) {
    throw new DomainError(
      'SOP_ONBOARDING_ITEM_SOP_ORG_ONLY',
      422,
      'Mọi mục trong bộ SOP hội nhập phải là quy trình SOP dùng chung với tổ chức và chưa bị xóa',
    );
  }
  if (pgErr?.code === '23514' && pgErr.message?.includes('SOP_ONBOARDING_PACK_ITEMS_LIMIT')) {
    throw new DomainError('SOP_ONBOARDING_PACK_ITEMS_LIMIT', 422, 'Mỗi bộ SOP hội nhập chỉ chứa tối đa 50 quy trình');
  }
  throw err;
}

export const sopOnboardingPackCreate = defineCommand({
  name: 'notes.onboarding_pack.create',
  input: zSopOnboardingPackCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (_input) => ({ type: 'notes.sop_onboarding_pack', id: 'new' }),
  handler: async (ctx, input): Promise<SopOnboardingPackWritten> => {
    const userId = await requireWholeOrgManager(ctx);
    await lockOnboardingPacksOrg(ctx);

    const countRow = await ctx.trx
      .selectFrom('ludy_notes.sop_onboarding_pack')
      .select(sql<number>`count(*)::int`.as('cnt'))
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    if ((countRow?.cnt ?? 0) >= SOP_ONBOARDING_PACKS_MAX) {
      throw new DomainError('SOP_ONBOARDING_PACKS_LIMIT', 422, 'Tổ chức đã đạt giới hạn tối đa 100 bộ SOP hội nhập');
    }

    const normalizedItems = normalizeItemsInput(input.items);
    await validateSopNotes(ctx.trx, ctx.orgId, normalizedItems);

    const description =
      input.description === undefined || input.description === null
        ? null
        : input.description.trim() || null;
    const roleLabel =
      input.roleLabel === undefined || input.roleLabel === null
        ? null
        : input.roleLabel.trim() || null;

    const inserted = await ctx.trx
      .insertInto('ludy_notes.sop_onboarding_pack')
      .values({
        org_id: ctx.orgId,
        title: input.title.trim(),
        description,
        role_label: roleLabel,
        active: input.active ?? true,
        created_by: userId,
        updated_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id'])
      .executeTakeFirstOrThrow();

    if (normalizedItems.length > 0) {
      try {
        await ctx.trx
          .insertInto('ludy_notes.sop_onboarding_pack_item')
          .values(
            normalizedItems.map((item, idx) => ({
              org_id: ctx.orgId,
              pack_id: inserted.id,
              note_id: item.noteId,
              position: idx,
              required: item.required,
              created_at: ctx.now,
              updated_at: ctx.now,
            })),
          )
          .execute();
      } catch (err) {
        rethrowPackConstraintError(err);
      }
    }

    const pack = await loadSinglePackSummary(ctx.trx, ctx.orgId, inserted.id);
    ctx.audit({
      packId: pack.id,
      active: pack.active,
      itemCount: pack.itemCount,
    });
    await ctx.emit('notes.onboarding_pack.created', {
      packId: pack.id,
      itemCount: pack.itemCount,
    });
    return { pack };
  },
});

export const sopOnboardingPackUpdate = defineCommand({
  name: 'notes.onboarding_pack.update',
  input: zSopOnboardingPackUpdate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'notes.sop_onboarding_pack', id: input.packId }),
  handler: async (ctx, input): Promise<SopOnboardingPackWritten> => {
    const userId = await requireWholeOrgManager(ctx);
    await lockOnboardingPacksOrg(ctx);

    const existing = await ctx.trx
      .selectFrom('ludy_notes.sop_onboarding_pack')
      .select(['id', 'title', 'description', 'role_label', 'active'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.packId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('SOP_ONBOARDING_PACK_NOT_FOUND', 404, 'Không tìm thấy bộ SOP hội nhập này');
    }

    const nextTitle = input.title !== undefined ? input.title.trim() : existing.title;
    const nextDescription =
      input.description === undefined
        ? existing.description
        : input.description === null
          ? null
          : input.description.trim() || null;
    const nextRoleLabel =
      input.roleLabel === undefined
        ? existing.role_label
        : input.roleLabel === null
          ? null
          : input.roleLabel.trim() || null;
    const nextActive = input.active !== undefined ? input.active : existing.active;

    await ctx.trx
      .updateTable('ludy_notes.sop_onboarding_pack')
      .set({
        title: nextTitle,
        description: nextDescription,
        role_label: nextRoleLabel,
        active: nextActive,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    if (input.items !== undefined) {
      const normalizedItems = normalizeItemsInput(input.items);
      await validateSopNotes(ctx.trx, ctx.orgId, normalizedItems);

      const keepNoteIds = normalizedItems.map((i) => i.noteId);
      if (keepNoteIds.length === 0) {
        await ctx.trx
          .deleteFrom('ludy_notes.sop_onboarding_pack_item')
          .where('org_id', '=', ctx.orgId)
          .where('pack_id', '=', existing.id)
          .execute();
      } else {
        await ctx.trx
          .deleteFrom('ludy_notes.sop_onboarding_pack_item')
          .where('org_id', '=', ctx.orgId)
          .where('pack_id', '=', existing.id)
          .where('note_id', 'not in', keepNoteIds)
          .execute();

        try {
          for (let idx = 0; idx < normalizedItems.length; idx += 1) {
            const item = normalizedItems[idx]!;
            await ctx.trx
              .insertInto('ludy_notes.sop_onboarding_pack_item')
              .values({
                org_id: ctx.orgId,
                pack_id: existing.id,
                note_id: item.noteId,
                position: idx,
                required: item.required,
                created_at: ctx.now,
                updated_at: ctx.now,
              })
              .onConflict((oc) =>
                oc.columns(['org_id', 'pack_id', 'note_id']).doUpdateSet({
                  position: idx,
                  required: item.required,
                  updated_at: ctx.now,
                }),
              )
              .execute();
          }
        } catch (err) {
          rethrowPackConstraintError(err);
        }
      }
    }

    const pack = await loadSinglePackSummary(ctx.trx, ctx.orgId, existing.id);
    ctx.audit({
      packId: pack.id,
      active: pack.active,
      itemCount: pack.itemCount,
    });
    await ctx.emit('notes.onboarding_pack.updated', {
      packId: pack.id,
      active: pack.active,
      itemCount: pack.itemCount,
    });
    return { pack };
  },
});

export const sopOnboardingPackDelete = defineCommand({
  name: 'notes.onboarding_pack.delete',
  input: zSopOnboardingPackRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'notes.sop_onboarding_pack', id: input.packId }),
  handler: async (ctx, input): Promise<SopOnboardingPackDeleted> => {
    await requireWholeOrgManager(ctx);
    await lockOnboardingPacksOrg(ctx);

    const deleted = await ctx.trx
      .deleteFrom('ludy_notes.sop_onboarding_pack')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.packId)
      .returning(['id'])
      .executeTakeFirst();
    if (!deleted) {
      throw new DomainError('SOP_ONBOARDING_PACK_NOT_FOUND', 404, 'Không tìm thấy bộ SOP hội nhập này');
    }

    ctx.audit({ packId: deleted.id });
    await ctx.emit('notes.onboarding_pack.deleted', { packId: deleted.id });
    return { packId: deleted.id, deleted: true };
  },
});

export const sopOnboardingPackAssign = defineCommand({
  name: 'notes.onboarding_pack.assign',
  input: zSopOnboardingPackAssign,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'notes.sop_onboarding_pack', id: input.packId }),
  handler: async (ctx, input): Promise<SopOnboardingPackAssigned> => {
    const userId = await requireWholeOrgManager(ctx);
    await lockOnboardingPacksOrg(ctx);

    const pack = await ctx.trx
      .selectFrom('ludy_notes.sop_onboarding_pack')
      .select(['id', 'active'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.packId)
      .forShare()
      .executeTakeFirst();
    if (!pack) {
      throw new DomainError('SOP_ONBOARDING_PACK_NOT_FOUND', 404, 'Không tìm thấy bộ SOP hội nhập này');
    }

    const uniqueUserIds = [...new Set(input.assigneeUserIds)];
    const { rows: validMembers } = await sql<{ user_id: string }>`
      SELECT m.user_id
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.user_id = ANY(${uniqueUserIds}::uuid[])
        AND m.role IN ('owner', 'admin', 'member')
        AND (
          m.role = 'owner'
          OR NOT EXISTS (
            SELECT 1
            FROM ludy_kernel.role_assignment ra
            WHERE ra.org_id = m.org_id
              AND ra.user_id = m.user_id
          )
          OR EXISTS (
            SELECT 1
            FROM ludy_kernel.role_assignment ra
            WHERE ra.org_id = m.org_id
              AND ra.user_id = m.user_id
              AND ra.legal_entity_id IS NULL
          )
        )`.execute(ctx.trx);
    const validSet = new Set(validMembers.map((m) => m.user_id));
    for (const uid of uniqueUserIds) {
      if (!validSet.has(uid)) {
        throw new DomainError(
          'SOP_ONBOARDING_ASSIGNEE_INVALID',
          422,
          'Chỉ có thể giao bộ SOP hội nhập cho thành viên có phạm vi toàn tổ chức',
        );
      }
    }

    const dueOn = input.dueOn === undefined ? null : input.dueOn;
    const assignments: SopOnboardingAssignmentItem[] = [];
    for (const assigneeId of uniqueUserIds) {
      const row = await ctx.trx
        .insertInto('ludy_notes.sop_onboarding_assignment')
        .values({
          org_id: ctx.orgId,
          pack_id: pack.id,
          assignee_user_id: assigneeId,
          assigned_by: userId,
          due_on: dueOn,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .onConflict((oc) =>
          oc.columns(['org_id', 'pack_id', 'assignee_user_id']).doUpdateSet({
            due_on: input.dueOn === undefined ? sql`ludy_notes.sop_onboarding_assignment.due_on` : dueOn,
            updated_at: ctx.now,
          }),
        )
        .returning(['id', 'pack_id', 'assignee_user_id', 'assigned_by', 'due_on', 'created_at', 'updated_at'])
        .executeTakeFirstOrThrow();
      assignments.push({
        id: row.id,
        packId: row.pack_id,
        assigneeUserId: row.assignee_user_id,
        assignedBy: row.assigned_by,
        dueOn: row.due_on,
        createdAt: toIso(row.created_at),
        updatedAt: toIso(row.updated_at),
      });
    }

    ctx.audit({
      packId: pack.id,
      assigneeCount: assignments.length,
      hasDueOn: dueOn !== null,
    });
    await ctx.emit('notes.onboarding_pack.assigned', {
      packId: pack.id,
      assigneeCount: assignments.length,
    });
    return { packId: pack.id, assignments };
  },
});

export const sopOnboardingPackUnassign = defineCommand({
  name: 'notes.onboarding_pack.unassign',
  input: zSopOnboardingPackUnassign,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'notes.sop_onboarding_pack', id: input.packId }),
  handler: async (ctx, input): Promise<SopOnboardingPackUnassigned> => {
    await requireWholeOrgManager(ctx);
    await lockOnboardingPacksOrg(ctx);

    const deleted = await ctx.trx
      .deleteFrom('ludy_notes.sop_onboarding_assignment')
      .where('org_id', '=', ctx.orgId)
      .where('pack_id', '=', input.packId)
      .where('assignee_user_id', '=', input.assigneeUserId)
      .returning(['id'])
      .executeTakeFirst();

    ctx.audit({
      packId: input.packId,
      assigneeUserId: input.assigneeUserId,
      removed: deleted !== undefined,
    });
    if (deleted) {
      await ctx.emit('notes.onboarding_pack.unassigned', {
        packId: input.packId,
        assigneeUserId: input.assigneeUserId,
      });
    }
    return {
      packId: input.packId,
      assigneeUserId: input.assigneeUserId,
      removed: deleted !== undefined,
    };
  },
});

export const sopOnboardingPackList = defineQuery({
  name: 'notes.onboarding_pack.list',
  input: zSopOnboardingPackListInput,
  access: WRITERS,
  handler: async (ctx, input): Promise<SopOnboardingPackSummary[]> => {
    if (ctx.actor.type !== 'user') return [];
    const isManager = (ctx.role === 'owner' || ctx.role === 'admin') && (await hasWholeOrgScope(ctx.trx));

    let q = ctx.trx
      .selectFrom('ludy_notes.sop_onboarding_pack')
      .select(['id', 'title', 'description', 'role_label', 'active', 'created_by', 'updated_by', 'created_at', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .orderBy('active', 'desc')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(SOP_ONBOARDING_PACKS_MAX);

    if (!isManager || !input.includeInactive) {
      q = q.where('active', '=', true);
    }

    const packs = await q.execute();
    if (packs.length === 0) return [];
    const packIds = packs.map((p) => p.id);
    const [itemsByPack, countsByPack] = await Promise.all([
      loadPackItemsByPack(ctx.trx, ctx.orgId, packIds),
      loadAssigneeCountsByPack(ctx.trx, ctx.orgId, packIds),
    ]);
    return packs.map((p) => buildPackSummary(p, itemsByPack.get(p.id) ?? [], countsByPack.get(p.id) ?? 0));
  },
});

export const sopOnboardingPackProgress = defineQuery({
  name: 'notes.onboarding_pack.progress',
  input: zSopOnboardingPackRef,
  access: WRITERS,
  handler: async (ctx, input): Promise<SopOnboardingPackProgress> => {
    requireHumanUser(ctx);
    const pack = await loadSinglePackSummary(ctx.trx, ctx.orgId, input.packId);

    const assignments = await ctx.trx
      .selectFrom('ludy_notes.sop_onboarding_assignment')
      .select(['id', 'assignee_user_id', 'due_on', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('pack_id', '=', pack.id)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .limit(500)
      .execute();

    if (assignments.length === 0) {
      return { pack, assignees: [] };
    }

    const assigneeIds = assignments.map((a) => a.assignee_user_id);
    const noteIds = pack.items.map((i) => i.noteId);

    const [names, ackRows] = await Promise.all([
      loadMemberNames(ctx.trx, assigneeIds),
      noteIds.length === 0
        ? Promise.resolve([])
        : ctx.trx
            .selectFrom('ludy_notes.note_read_ack')
            .select(['user_id', 'note_id', 'acknowledged_revision', 'acknowledged_at'])
            .where('org_id', '=', ctx.orgId)
            .where('note_id', 'in', noteIds)
            .where('user_id', 'in', assigneeIds)
            .execute(),
    ]);

    const ackByUser = new Map<string, Map<string, { revision: number; at: string }>>();
    for (const row of ackRows) {
      let userMap = ackByUser.get(row.user_id);
      if (!userMap) {
        userMap = new Map();
        ackByUser.set(row.user_id, userMap);
      }
      userMap.set(row.note_id, {
        revision: row.acknowledged_revision,
        at: toIso(row.acknowledged_at),
      });
    }

    const assignees: SopOnboardingAssigneeProgress[] = assignments.map((a) => {
      const stats = computeItemsProgress(pack.items, ackByUser.get(a.assignee_user_id) ?? new Map());
      return {
        assignmentId: a.id,
        assigneeUserId: a.assignee_user_id,
        assigneeName: names.get(a.assignee_user_id) ?? null,
        dueOn: a.due_on,
        assignedAt: toIso(a.created_at),
        ...stats,
      };
    });

    return { pack, assignees };
  },
});

export const sopOnboardingMyPending = defineQuery({
  name: 'notes.onboarding_pack.my_pending',
  input: z.strictObject({}),
  access: WRITERS,
  handler: async (ctx): Promise<SopOnboardingMyPendingResult> => {
    const userId = requireHumanUser(ctx);

    const assignments = await ctx.trx
      .selectFrom('ludy_notes.sop_onboarding_assignment as a')
      .innerJoin('ludy_notes.sop_onboarding_pack as p', (join) =>
        join
          .onRef('p.org_id', '=', 'a.org_id')
          .onRef('p.id', '=', 'a.pack_id'),
      )
      .select([
        'a.id as assignment_id',
        'a.pack_id',
        'a.due_on',
        'a.created_at as assigned_at',
        'p.title',
        'p.description',
        'p.role_label',
      ])
      .where('a.org_id', '=', ctx.orgId)
      .where('a.assignee_user_id', '=', userId)
      .where('p.active', '=', true)
      .orderBy(sql`a.due_on ASC NULLS LAST`)
      .orderBy('a.created_at', 'desc')
      .orderBy('a.id', 'desc')
      .limit(SOP_ONBOARDING_PACKS_MAX)
      .execute();

    if (assignments.length === 0) {
      return { packs: [] };
    }

    const packIds = assignments.map((a) => a.pack_id);
    const itemsByPack = await loadPackItemsByPack(ctx.trx, ctx.orgId, packIds);
    const allNoteIds = [...new Set([...itemsByPack.values()].flatMap((list) => list.map((i) => i.noteId)))];

    const ackRows =
      allNoteIds.length === 0
        ? []
        : await ctx.trx
            .selectFrom('ludy_notes.note_read_ack')
            .select(['note_id', 'acknowledged_revision', 'acknowledged_at'])
            .where('org_id', '=', ctx.orgId)
            .where('user_id', '=', userId)
            .where('note_id', 'in', allNoteIds)
            .execute();

    const ackByNote = new Map<string, { revision: number; at: string }>();
    for (const row of ackRows) {
      ackByNote.set(row.note_id, {
        revision: row.acknowledged_revision,
        at: toIso(row.acknowledged_at),
      });
    }

    const packs: SopOnboardingMyPendingPack[] = [];
    for (const a of assignments) {
      const items = itemsByPack.get(a.pack_id) ?? [];
      const stats = computeItemsProgress(items, ackByNote);
      if (stats.pendingCount > 0 || stats.outdatedCount > 0) {
        packs.push({
          assignmentId: a.assignment_id,
          packId: a.pack_id,
          title: a.title,
          description: a.description,
          roleLabel: a.role_label,
          dueOn: a.due_on,
          assignedAt: toIsoNullable(a.assigned_at) ?? new Date().toISOString(),
          ...stats,
        });
      }
    }

    return { packs };
  },
});

export const onboardingPackCommands = [
  sopOnboardingPackCreate,
  sopOnboardingPackUpdate,
  sopOnboardingPackDelete,
  sopOnboardingPackAssign,
  sopOnboardingPackUnassign,
] as const;
export const onboardingPackQueries = [
  sopOnboardingPackList,
  sopOnboardingPackProgress,
  sopOnboardingMyPending,
] as const;
