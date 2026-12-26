// SPDX-License-Identifier: AGPL-3.0-only
// Bounded multi-select bulk actions on Deals List View (#11030):
// move_stage (with optional lostReason), reassign_owner, and set_close_date for up to 50 deals atomically
// via a single Runtime.execute() transaction. Deadlock-safe (pipeline advisory lock before row locks on move_stage;
// deal rows locked FOR UPDATE in ascending UUID order). Writes one zero-PII audit row and closes moot Dy next steps.
import { sql } from 'kysely';
import {
  REBALANCE_AT,
  REFERRAL_WON_ACTIVITY_KIND,
  keyBetween,
  spreadKeys,
  zDealBulkUpdate,
  type DealBulkUpdateResult,
  type DealStageKind,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, type CommandContext } from '@ludy/kernel-runtime';
import { assertDealOwnersNotLockedByOrder, assertOwner, lockPipeline } from './deals.ts';
import { triggerEmailSequencesForCrm } from './email-sequence-trigger.ts';
import { closeNextSteps } from './next-steps.ts';

const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];

interface LockedDealRow {
  id: string;
  party_id: string;
  stage_id: string;
  sort_key: string;
  expected_close: Date | string | null;
  owner_user_id: string | null;
  lost_reason: string | null;
  closed_at: Date | string | null;
  currency: string;
  referred_by_party_id: string | null;
  referral_won_at: Date | string | null;
  version: number;
}

const oneLine = (value: string): string => value.replace(/\s+/g, ' ').trim();
const day = (value: Date | string | null): string | null =>
  value === null ? null : typeof value === 'string' ? value.slice(0, 10) : value.toISOString().slice(0, 10);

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

// Keep this single-table FOR UPDATE without joining pipeline_stage so READ COMMITTED EvalPlanQual rechecks
// never drop rows when a concurrent crm.deal.move updates stage_id while reassign_owner/set_close_date waits.
async function lockDealsInOrder(ctx: CommandContext, sortedIds: readonly string[]): Promise<LockedDealRow[]> {
  if (sortedIds.length === 0) return [];
  return ctx.trx
    .selectFrom('ludy_crm.deal')
    .select([
      'id',
      'party_id',
      'stage_id',
      'sort_key',
      'expected_close',
      'owner_user_id',
      'lost_reason',
      'closed_at',
      'currency',
      'referred_by_party_id',
      'referral_won_at',
      'version',
    ])
    .where('org_id', '=', ctx.orgId)
    .where(sql<boolean>`id = ANY(${[...sortedIds]}::uuid[])`)
    .orderBy('id', 'asc')
    .forUpdate()
    .execute();
}

export const dealBulkUpdate = defineCommand({
  name: 'crm.deal.bulk_update',
  input: zDealBulkUpdate,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input): Promise<DealBulkUpdateResult> => {
    const userId = requireHumanBrowserUser(ctx);
    const uniqueIds = [...new Set(input.dealIds.map((id) => id.toLowerCase()))].sort();

    if (input.action === 'move_stage') {
      // Lock pipeline before any deal row locks (matches crm.deal.move lock hierarchy).
      await lockPipeline(ctx);
      const stage = await ctx.trx
        .selectFrom('ludy_crm.pipeline_stage as s')
        .innerJoin('ludy_crm.pipeline as pl', (j) => j.onRef('pl.org_id', '=', 's.org_id').onRef('pl.id', '=', 's.pipeline_id'))
        .select(['s.id', 's.name', 's.kind', 'pl.archived_at'])
        .where('s.org_id', '=', ctx.orgId)
        .where('s.id', '=', input.stageId)
        .executeTakeFirst();
      if (!stage) throw new DomainError('STAGE_NOT_FOUND', 404, 'Không tìm thấy giai đoạn này');
      if (stage.archived_at !== null) {
        throw new DomainError('PIPELINE_ARCHIVED', 422, 'Không thể chuyển cơ hội vào quy trình bán hàng đã lưu trữ');
      }

      const stageKind = stage.kind as DealStageKind;
      const closing = stageKind !== 'open';
      const normalizedLostReason = input.lostReason ? oneLine(input.lostReason) || null : null;
      if (normalizedLostReason !== null && stageKind !== 'lost') {
        throw new DomainError('DEAL_LOST_REASON_INVALID', 422, 'Lý do chỉ ghi khi chuyển cơ hội sang giai đoạn thua');
      }

      // Check target stage's current tail sort_key to decide whether rebalancing is needed.
      const tailRow = await ctx.trx
        .selectFrom('ludy_crm.deal')
        .select('sort_key')
        .where('org_id', '=', ctx.orgId)
        .where('stage_id', '=', stage.id)
        .orderBy('sort_key', 'desc')
        .orderBy('id', 'desc')
        .limit(1)
        .executeTakeFirst();
      const tailKey = tailRow?.sort_key ?? null;
      const needsRebalance = tailKey !== null && tailKey.length > REBALANCE_AT;

      let lockedDeals: LockedDealRow[];
      let existingInTarget: { id: string; sort_key: string }[] = [];

      if (needsRebalance) {
        // Lock both requested deals and existing target-stage rows in one global ascending UUID order so
        // rebalancing never deadlocks with concurrent non-pipeline bulk updates (reassign_owner / set_close_date).
        const targetStageRows = await ctx.trx
          .selectFrom('ludy_crm.deal')
          .select(['id', 'sort_key'])
          .where('org_id', '=', ctx.orgId)
          .where('stage_id', '=', stage.id)
          .execute();
        const requestedSet = new Set(uniqueIds);
        const allLockIds = [...new Set([...uniqueIds, ...targetStageRows.map((r) => r.id)])].sort();
        const allLocked = await lockDealsInOrder(ctx, allLockIds);
        lockedDeals = allLocked.filter((r) => requestedSet.has(r.id));
        existingInTarget = allLocked
          .filter((r) => r.stage_id === stage.id)
          .map((r) => ({ id: r.id, sort_key: r.sort_key }))
          .sort((a, b) => (a.sort_key < b.sort_key ? -1 : a.sort_key > b.sort_key ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      } else {
        lockedDeals = await lockDealsInOrder(ctx, uniqueIds);
      }

      const stageChangedDeals = lockedDeals.filter((d) => d.stage_id !== stage.id);
      const lostReasonOnlyDeals = lockedDeals.filter(
        (d) =>
          d.stage_id === stage.id &&
          stageKind === 'lost' &&
          normalizedLostReason !== null &&
          normalizedLostReason !== d.lost_reason,
      );

      if (stageChangedDeals.length > 0) {
        let movingKeys: string[];
        if (needsRebalance) {
          const allKeys = spreadKeys(existingInTarget.length + stageChangedDeals.length);
          if (existingInTarget.length > 0) {
            const existingIds = existingInTarget.map((r) => r.id);
            const existingKeys = allKeys.slice(0, existingInTarget.length);
            await sql`
              UPDATE ludy_crm.deal AS d
              SET sort_key = v.sort_key
              FROM unnest(${existingIds}::uuid[], ${existingKeys}::text[]) AS v(id, sort_key)
              WHERE d.org_id = ${ctx.orgId}::uuid AND d.id = v.id
            `.execute(ctx.trx);
          }
          movingKeys = allKeys.slice(existingInTarget.length);
        } else if (tailKey === null) {
          movingKeys = spreadKeys(stageChangedDeals.length);
        } else {
          movingKeys = [];
          let cursor: string | null = tailKey;
          for (let i = 0; i < stageChangedDeals.length; i++) {
            cursor = keyBetween(cursor, null);
            movingKeys.push(cursor);
          }
        }

        const movingIds = stageChangedDeals.map((d) => d.id);
        // Safe to read source stage kinds in a separate query because move_stage holds lockPipeline(ctx).
        const fromStageIds = [...new Set(stageChangedDeals.map((d) => d.stage_id))];
        const fromStageRows = await ctx.trx
          .selectFrom('ludy_crm.pipeline_stage')
          .select(['id', 'kind'])
          .where('org_id', '=', ctx.orgId)
          .where(sql<boolean>`id = ANY(${fromStageIds}::uuid[])`)
          .execute();
        const fromStageKindById = new Map(fromStageRows.map((r) => [r.id, r.kind]));
        // Preserve closed_at (and lost_reason on lost-to-lost when not replaced) for cross-pipeline same-closed-kind moves (#12026).
        const preserveClosed = stageChangedDeals.map((d) => closing && fromStageKindById.get(d.stage_id) === stageKind);

        if (stageKind === 'won') {
          await sql`
            UPDATE ludy_crm.deal AS d
            SET stage_id = ${stage.id}::uuid,
                sort_key = v.sort_key,
                closed_at = CASE
                  WHEN v.preserve_closed AND d.closed_at IS NOT NULL THEN d.closed_at
                  ELSE ${ctx.now}::timestamptz
                END,
                lost_reason = NULL,
                referral_won_at = CASE
                  WHEN d.referred_by_party_id IS NOT NULL AND d.referral_won_at IS NULL THEN ${ctx.now}::timestamptz
                  ELSE d.referral_won_at
                END,
                version = d.version + 1,
                updated_by = ${userId}::uuid,
                updated_at = ${ctx.now}::timestamptz
            FROM unnest(${movingIds}::uuid[], ${movingKeys}::text[], ${preserveClosed}::boolean[]) AS v(id, sort_key, preserve_closed)
            WHERE d.org_id = ${ctx.orgId}::uuid AND d.id = v.id
          `.execute(ctx.trx);
        } else if (stageKind === 'lost') {
          await sql`
            UPDATE ludy_crm.deal AS d
            SET stage_id = ${stage.id}::uuid,
                sort_key = v.sort_key,
                closed_at = CASE
                  WHEN v.preserve_closed AND d.closed_at IS NOT NULL THEN d.closed_at
                  ELSE ${ctx.now}::timestamptz
                END,
                lost_reason = CASE
                  WHEN v.preserve_closed THEN COALESCE(${normalizedLostReason}::text, d.lost_reason)
                  ELSE ${normalizedLostReason}::text
                END,
                version = d.version + 1,
                updated_by = ${userId}::uuid,
                updated_at = ${ctx.now}::timestamptz
            FROM unnest(${movingIds}::uuid[], ${movingKeys}::text[], ${preserveClosed}::boolean[]) AS v(id, sort_key, preserve_closed)
            WHERE d.org_id = ${ctx.orgId}::uuid AND d.id = v.id
          `.execute(ctx.trx);
        } else {
          await sql`
            UPDATE ludy_crm.deal AS d
            SET stage_id = ${stage.id}::uuid,
                sort_key = v.sort_key,
                closed_at = NULL,
                lost_reason = NULL,
                version = d.version + 1,
                updated_by = ${userId}::uuid,
                updated_at = ${ctx.now}::timestamptz
            FROM unnest(${movingIds}::uuid[], ${movingKeys}::text[]) AS v(id, sort_key)
            WHERE d.org_id = ${ctx.orgId}::uuid AND d.id = v.id
          `.execute(ctx.trx);
        }

        await ctx.trx
          .insertInto('ludy_crm.deal_stage_history')
          .values(
            stageChangedDeals.map((d) => ({
              org_id: ctx.orgId,
              deal_id: d.id,
              from_stage_id: d.stage_id,
              to_stage_id: stage.id,
              changed_by: userId,
              changed_at: ctx.now,
            })),
          )
          .execute();

        const newlyClosedDeals = closing
          ? stageChangedDeals.filter((d) => fromStageKindById.get(d.stage_id) !== stageKind)
          : [];
        const newlyClosedIds = new Set(newlyClosedDeals.map((d) => d.id));

        for (const d of stageChangedDeals) {
          await closeNextSteps(ctx, d.id, closing ? 'deal_closed' : 'deal_moved');
          const enteredClosedKind = newlyClosedIds.has(d.id);
          const activityKind = enteredClosedKind
            ? stageKind === 'won'
              ? 'deal.won'
              : 'deal.lost'
            : 'deal.stage_changed';
          const activitySummary = enteredClosedKind
            ? stageKind === 'won'
              ? 'Cơ hội đã thắng'
              : 'Cơ hội đã thua'
            : 'Chuyển cơ hội sang giai đoạn khác';
          await ctx.activity('kernel.party', d.party_id, activityKind, activitySummary);
          if (stageKind === 'won' && d.referred_by_party_id !== null && d.referral_won_at === null) {
            await ctx.activity('kernel.party', d.referred_by_party_id, REFERRAL_WON_ACTIVITY_KIND, 'Cơ hội được giới thiệu đã thắng');
          }
          if (enteredClosedKind && stageKind === 'won') {
            await ctx.emit('crm.deal.won', {
              deal_id: d.id,
              party_id: d.party_id,
              value_amount: '0',
              currency: d.currency,
              won_at: ctx.now.toISOString(),
            });
          }
        }

        if (stageKind === 'won' || stageKind === 'lost') {
          const triggeredPartyIds = [...new Set(newlyClosedDeals.map((d) => d.party_id))];
          if (triggeredPartyIds.length > 0) {
            await triggerEmailSequencesForCrm(ctx, {
              triggerKind: stageKind === 'won' ? 'deal_won' : 'deal_lost',
              partyIds: triggeredPartyIds,
              stageId: stage.id,
            });
          }
        }
      }

      if (lostReasonOnlyDeals.length > 0) {
        const reasonIds = lostReasonOnlyDeals.map((d) => d.id);
        await ctx.trx
          .updateTable('ludy_crm.deal')
          .set({
            lost_reason: normalizedLostReason,
            version: sql<number>`version + 1`,
            updated_by: userId,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', 'in', reasonIds)
          .execute();

        for (const id of reasonIds) {
          await closeNextSteps(ctx, id, 'deal_closed');
        }
      }

      const updatedSet = new Set([...stageChangedDeals.map((d) => d.id), ...lostReasonOnlyDeals.map((d) => d.id)]);
      const updatedIds = uniqueIds.filter((id) => updatedSet.has(id));
      const skippedIds = uniqueIds.filter((id) => !updatedSet.has(id));
      ctx.audit({
        action: input.action,
        dealIds: updatedIds,
        skippedIds,
        count: updatedIds.length,
        toStageId: stage.id,
      });
      return { updatedIds, skippedIds };
    }

    if (input.action === 'reassign_owner') {
      const targetOwnerId = input.ownerUserId?.toLowerCase() ?? null;
      await assertOwner(ctx, targetOwnerId);
      const lockedDeals = await lockDealsInOrder(ctx, uniqueIds);
      const changedIds = lockedDeals.filter((d) => d.owner_user_id !== targetOwnerId).map((d) => d.id);

      if (changedIds.length > 0) {
        await assertDealOwnersNotLockedByOrder(ctx, changedIds);

        await ctx.trx
          .updateTable('ludy_crm.deal')
          .set({
            owner_user_id: targetOwnerId,
            version: sql<number>`version + 1`,
            updated_by: userId,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', 'in', changedIds)
          .execute();

        for (const id of changedIds) {
          await closeNextSteps(ctx, id, 'deal_edited');
        }
      }

      const updatedSet = new Set(changedIds);
      const updatedIds = uniqueIds.filter((id) => updatedSet.has(id));
      const skippedIds = uniqueIds.filter((id) => !updatedSet.has(id));
      ctx.audit({
        action: input.action,
        dealIds: updatedIds,
        skippedIds,
        count: updatedIds.length,
        ownerUserId: targetOwnerId,
      });
      return { updatedIds, skippedIds };
    }

    // input.action === 'set_close_date'
    const lockedDeals = await lockDealsInOrder(ctx, uniqueIds);
    const changedIds = lockedDeals.filter((d) => day(d.expected_close) !== input.expectedClose).map((d) => d.id);

    if (changedIds.length > 0) {
      await ctx.trx
        .updateTable('ludy_crm.deal')
        .set({
          expected_close: input.expectedClose,
          version: sql<number>`version + 1`,
          updated_by: userId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', changedIds)
        .execute();

      for (const id of changedIds) {
        await closeNextSteps(ctx, id, 'deal_edited');
      }
    }

    const updatedSet = new Set(changedIds);
    const updatedIds = uniqueIds.filter((id) => updatedSet.has(id));
    const skippedIds = uniqueIds.filter((id) => !updatedSet.has(id));
    ctx.audit({
      action: input.action,
      dealIds: updatedIds,
      skippedIds,
      count: updatedIds.length,
      expectedClose: input.expectedClose,
    });
    return { updatedIds, skippedIds };
  },
});

export const dealBulkCommands = [dealBulkUpdate];
