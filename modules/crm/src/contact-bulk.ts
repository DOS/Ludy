// SPDX-License-Identifier: AGPL-3.0-only
// Bounded multi-select bulk actions on Contacts & Companies lists (#11198):
// add_tags, remove_tags, assign_owner, set_lifecycle_stage, archive, and unarchive for up to 100 parties
// atomically via a single Runtime.execute() transaction. Deadlock-safe (ludy_kernel.party and ludy_crm.party_profile
// locked FOR UPDATE in ascending UUID order). Any invalid, missing, merged, PDPL-erased, or cross-org party ID
// rolls back the entire transaction with 404 PARTY_NOT_FOUND (zero partial mutations, zero existence oracle).
// Writes one zero-PII audit row per invocation.
import { sql } from 'kysely';
import {
  PARTY_TAGS_MAX_PER_PARTY,
  normalizePartyTags,
  zPartyBulkUpdate,
  type PartyBulkUpdateResult,
  type PartyLifecycleStage,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, type CommandContext } from '@ludy/kernel-runtime';
import { triggerEmailSequencesForCrm } from './email-sequence-trigger.ts';

const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];

interface LockedPartyRow {
  id: string;
  kind: 'organization' | 'person';
  duplicate_of: string | null;
  erased_at: Date | string | null;
}

interface LockedProfileRow {
  party_id: string;
  lifecycle_stage: PartyLifecycleStage;
  target_owner_user_id: string | null;
  tags: string[];
  archived_at: Date | string | null;
}

// Strict human browser actor guard: refuses non-user actors, MCP grants, extension tokens, meeting bots,
// org-chart agents, member Vy background runs, and member briefings.
function requireHumanBrowserUser(ctx: CommandContext): string {
  if (
    ctx.actor.type !== 'user' ||
    ctx.actor.mcp !== undefined ||
    ctx.actor.extension !== undefined ||
    ctx.actor.bot !== undefined ||
    ctx.agent !== null ||
    ctx.memberVy !== null ||
    Boolean(ctx.memberBriefing)
  ) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng trên trình duyệt mới thực hiện thao tác hàng loạt được');
  }
  return ctx.actor.userId;
}

async function assertOrgMember(ctx: Pick<CommandContext, 'trx' | 'orgId'>, userId: string): Promise<void> {
  const res = await sql<{ user_id: string }>`
    SELECT m.user_id
    FROM ludy_kernel.tenant_member m
    WHERE m.org_id = ${ctx.orgId}::uuid AND m.user_id = ${userId}::uuid
    LIMIT 1
  `.execute(ctx.trx);
  if (!res.rows[0]) {
    throw new DomainError('MEMBER_NOT_FOUND', 422, 'Nhân sự được chọn không thuộc tổ chức này');
  }
}

function mergeTags(existing: readonly string[], adding: readonly string[]): string[] {
  const seen = new Map<string, string>();
  for (const tag of existing) {
    const key = tag.toLowerCase();
    if (!seen.has(key)) seen.set(key, tag);
  }
  for (const tag of adding) {
    const key = tag.toLowerCase();
    if (!seen.has(key)) seen.set(key, tag);
  }
  return [...seen.values()].sort((a, b) => {
    const la = a.toLowerCase();
    const lb = b.toLowerCase();
    if (la < lb) return -1;
    if (la > lb) return 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

function sameTagList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export const contactBulkUpdate = defineCommand({
  name: 'crm.contact.bulk_update',
  input: zPartyBulkUpdate,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input): Promise<PartyBulkUpdateResult> => {
    const userId = requireHumanBrowserUser(ctx);
    const uniqueIds = [...new Set(input.partyIds.map((id) => id.toLowerCase()))].sort();

    // 1. Validate action targets before acquiring row locks.
    let normalizedTags: string[] = [];
    if (input.action === 'add_tags' || input.action === 'remove_tags') {
      const parsed = normalizePartyTags(input.tags);
      if (parsed === null || parsed.length === 0) {
        throw new DomainError('PARTY_TAG_INVALID', 422, 'Thẻ không hợp lệ (tối đa 50 ký tự, không chứa ký tự điều khiển)');
      }
      normalizedTags = parsed;
    }

    let targetOwnerId: string | null = null;
    if (input.action === 'assign_owner') {
      targetOwnerId = input.ownerUserId?.toLowerCase() ?? null;
      if (targetOwnerId !== null) {
        await assertOrgMember(ctx, targetOwnerId);
      }
    }

    // 2. Lock all requested parties in ascending UUID order. Any missing, cross-org, merged, or PDPL-erased ID
    // fails the entire transaction atomically with 404 PARTY_NOT_FOUND (zero partial mutations).
    const lockedParties = await sql<LockedPartyRow>`
      SELECT p.id, p.kind, p.duplicate_of, p.erased_at
      FROM ludy_kernel.party p
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.id = ANY(${uniqueIds}::uuid[])
      ORDER BY p.id ASC
      FOR NO KEY UPDATE
    `.execute(ctx.trx);

    if (
      lockedParties.rows.length !== uniqueIds.length ||
      lockedParties.rows.some((p) => p.duplicate_of !== null || p.erased_at !== null)
    ) {
      throw new DomainError('PARTY_NOT_FOUND', 404, 'Một hoặc nhiều liên hệ hoặc công ty không tồn tại hoặc không hợp lệ');
    }

    // 3. Lock existing CRM party_profile rows in ascending party_id order (deadlock-safe).
    const lockedProfiles = await sql<LockedProfileRow>`
      SELECT pp.party_id, pp.lifecycle_stage, pp.target_owner_user_id, pp.tags, pp.archived_at
      FROM ludy_crm.party_profile pp
      WHERE pp.org_id = ${ctx.orgId}::uuid
        AND pp.party_id = ANY(${uniqueIds}::uuid[])
      ORDER BY pp.party_id ASC
      FOR UPDATE
    `.execute(ctx.trx);

    const profileByParty = new Map<string, LockedProfileRow>(lockedProfiles.rows.map((r) => [r.party_id, r]));

    if (input.action === 'add_tags') {
      const updates: Array<{ party_id: string; tags: string[] }> = [];
      const partiesByAddedTagSet = new Map<string, { tags: string[]; partyIds: string[] }>();
      for (const partyId of uniqueIds) {
        const existing = profileByParty.get(partyId)?.tags ?? [];
        const existingLower = new Set(existing.map((t) => t.toLowerCase()));
        const next = mergeTags(existing, normalizedTags);
        if (next.length > PARTY_TAGS_MAX_PER_PARTY) {
          throw new DomainError('PARTY_TAGS_LIMIT', 422, `Mỗi liên hệ hoặc công ty chỉ được gắn tối đa ${PARTY_TAGS_MAX_PER_PARTY} thẻ`);
        }
        if (!sameTagList(existing, next)) {
          updates.push({ party_id: partyId, tags: next });
          const addedForParty = normalizedTags.filter((tag) => !existingLower.has(tag.toLowerCase()));
          if (addedForParty.length > 0) {
            const setKey = addedForParty.map((t) => t.toLowerCase()).join('\0');
            const group = partiesByAddedTagSet.get(setKey);
            if (group) {
              group.partyIds.push(partyId);
            } else {
              partiesByAddedTagSet.set(setKey, { tags: addedForParty, partyIds: [partyId] });
            }
          }
        }
      }

      if (updates.length > 0) {
        const payload = JSON.stringify(updates);
        await sql`
          INSERT INTO ludy_crm.party_profile (org_id, party_id, tags, updated_by, created_at, updated_at)
          SELECT
            ${ctx.orgId}::uuid,
            (elem ->> 'party_id')::uuid,
            ARRAY(SELECT pg_catalog.jsonb_array_elements_text(elem -> 'tags')),
            ${userId}::uuid,
            ${ctx.now}::timestamptz,
            ${ctx.now}::timestamptz
          FROM pg_catalog.jsonb_array_elements(${payload}::jsonb) AS elem
          ON CONFLICT (org_id, party_id) DO UPDATE SET
            tags = EXCLUDED.tags,
            updated_by = EXCLUDED.updated_by,
            updated_at = EXCLUDED.updated_at
        `.execute(ctx.trx);

        for (const group of partiesByAddedTagSet.values()) {
          await triggerEmailSequencesForCrm(ctx, {
            triggerKind: 'tag_added',
            partyIds: group.partyIds,
            tags: group.tags,
          });
        }
      }

      const updatedSet = new Set(updates.map((u) => u.party_id));
      const updatedIds = uniqueIds.filter((id) => updatedSet.has(id));
      const skippedIds = uniqueIds.filter((id) => !updatedSet.has(id));
      ctx.audit({
        action: input.action,
        partyIds: updatedIds,
        skippedIds,
        count: updatedIds.length,
        tagCount: normalizedTags.length,
      });
      return { updatedIds, skippedIds };
    }

    if (input.action === 'remove_tags') {
      const removeKeys = new Set(normalizedTags.map((t) => t.toLowerCase()));
      const updates: Array<{ party_id: string; tags: string[] }> = [];
      for (const partyId of uniqueIds) {
        const existing = profileByParty.get(partyId)?.tags ?? [];
        if (existing.length === 0) continue;
        const next = existing.filter((t) => !removeKeys.has(t.toLowerCase()));
        if (next.length !== existing.length) {
          updates.push({ party_id: partyId, tags: next });
        }
      }

      if (updates.length > 0) {
        const payload = JSON.stringify(updates);
        await sql`
          UPDATE ludy_crm.party_profile AS pp
          SET
            tags = ARRAY(SELECT pg_catalog.jsonb_array_elements_text(elem -> 'tags')),
            updated_by = ${userId}::uuid,
            updated_at = ${ctx.now}::timestamptz
          FROM pg_catalog.jsonb_array_elements(${payload}::jsonb) AS elem
          WHERE pp.org_id = ${ctx.orgId}::uuid
            AND pp.party_id = (elem ->> 'party_id')::uuid
        `.execute(ctx.trx);
      }

      const updatedSet = new Set(updates.map((u) => u.party_id));
      const updatedIds = uniqueIds.filter((id) => updatedSet.has(id));
      const skippedIds = uniqueIds.filter((id) => !updatedSet.has(id));
      ctx.audit({
        action: input.action,
        partyIds: updatedIds,
        skippedIds,
        count: updatedIds.length,
        tagCount: normalizedTags.length,
      });
      return { updatedIds, skippedIds };
    }

    if (input.action === 'assign_owner') {
      const changedIds = uniqueIds.filter((partyId) => {
        const currentOwner = profileByParty.get(partyId)?.target_owner_user_id ?? null;
        return currentOwner !== targetOwnerId;
      });

      if (changedIds.length > 0) {
        await sql`
          INSERT INTO ludy_crm.party_profile (org_id, party_id, target_owner_user_id, updated_by, created_at, updated_at)
          SELECT
            ${ctx.orgId}::uuid,
            v.party_id,
            ${targetOwnerId}::uuid,
            ${userId}::uuid,
            ${ctx.now}::timestamptz,
            ${ctx.now}::timestamptz
          FROM pg_catalog.unnest(${changedIds}::uuid[]) AS v(party_id)
          ON CONFLICT (org_id, party_id) DO UPDATE SET
            target_owner_user_id = EXCLUDED.target_owner_user_id,
            updated_by = EXCLUDED.updated_by,
            updated_at = EXCLUDED.updated_at
        `.execute(ctx.trx);
      }

      const updatedSet = new Set(changedIds);
      const updatedIds = uniqueIds.filter((id) => updatedSet.has(id));
      const skippedIds = uniqueIds.filter((id) => !updatedSet.has(id));
      ctx.audit({
        action: input.action,
        partyIds: updatedIds,
        skippedIds,
        count: updatedIds.length,
        ownerUserId: targetOwnerId,
      });
      return { updatedIds, skippedIds };
    }

    if (input.action === 'set_lifecycle_stage') {
      const changedIds = uniqueIds.filter((partyId) => {
        const currentStage = profileByParty.get(partyId)?.lifecycle_stage ?? 'lead';
        return currentStage !== input.lifecycleStage;
      });

      if (changedIds.length > 0) {
        await sql`
          INSERT INTO ludy_crm.party_profile (org_id, party_id, lifecycle_stage, updated_by, created_at, updated_at)
          SELECT
            ${ctx.orgId}::uuid,
            v.party_id,
            ${input.lifecycleStage}::text,
            ${userId}::uuid,
            ${ctx.now}::timestamptz,
            ${ctx.now}::timestamptz
          FROM pg_catalog.unnest(${changedIds}::uuid[]) AS v(party_id)
          ON CONFLICT (org_id, party_id) DO UPDATE SET
            lifecycle_stage = EXCLUDED.lifecycle_stage,
            updated_by = EXCLUDED.updated_by,
            updated_at = EXCLUDED.updated_at
        `.execute(ctx.trx);
      }

      const updatedSet = new Set(changedIds);
      const updatedIds = uniqueIds.filter((id) => updatedSet.has(id));
      const skippedIds = uniqueIds.filter((id) => !updatedSet.has(id));
      ctx.audit({
        action: input.action,
        partyIds: updatedIds,
        skippedIds,
        count: updatedIds.length,
        lifecycleStage: input.lifecycleStage,
      });
      return { updatedIds, skippedIds };
    }

    if (input.action === 'archive') {
      const changedIds = uniqueIds.filter((partyId) => {
        const currentArchivedAt = profileByParty.get(partyId)?.archived_at ?? null;
        return currentArchivedAt === null;
      });

      if (changedIds.length > 0) {
        await sql`
          INSERT INTO ludy_crm.party_profile (org_id, party_id, archived_at, archived_by, updated_by, created_at, updated_at)
          SELECT
            ${ctx.orgId}::uuid,
            v.party_id,
            ${ctx.now}::timestamptz,
            ${userId}::uuid,
            ${userId}::uuid,
            ${ctx.now}::timestamptz,
            ${ctx.now}::timestamptz
          FROM pg_catalog.unnest(${changedIds}::uuid[]) AS v(party_id)
          ON CONFLICT (org_id, party_id) DO UPDATE SET
            archived_at = EXCLUDED.archived_at,
            archived_by = EXCLUDED.archived_by,
            updated_by = EXCLUDED.updated_by,
            updated_at = EXCLUDED.updated_at
        `.execute(ctx.trx);
      }

      const updatedSet = new Set(changedIds);
      const updatedIds = uniqueIds.filter((id) => updatedSet.has(id));
      const skippedIds = uniqueIds.filter((id) => !updatedSet.has(id));
      ctx.audit({
        action: input.action,
        partyIds: updatedIds,
        skippedIds,
        count: updatedIds.length,
      });
      return { updatedIds, skippedIds };
    }

    // input.action === 'unarchive'
    const changedIds = uniqueIds.filter((partyId) => {
      const currentArchivedAt = profileByParty.get(partyId)?.archived_at ?? null;
      return currentArchivedAt !== null;
    });

    if (changedIds.length > 0) {
      await sql`
        UPDATE ludy_crm.party_profile
        SET
          archived_at = NULL,
          archived_by = NULL,
          updated_by = ${userId}::uuid,
          updated_at = ${ctx.now}::timestamptz
        WHERE org_id = ${ctx.orgId}::uuid
          AND party_id = ANY(${changedIds}::uuid[])
      `.execute(ctx.trx);
    }

    const updatedSet = new Set(changedIds);
    const updatedIds = uniqueIds.filter((id) => updatedSet.has(id));
    const skippedIds = uniqueIds.filter((id) => !updatedSet.has(id));
    ctx.audit({
      action: input.action,
      partyIds: updatedIds,
      skippedIds,
      count: updatedIds.length,
    });
    return { updatedIds, skippedIds };
  },
});

export const contactBulkCommands = [contactBulkUpdate];
