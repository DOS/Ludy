// SPDX-License-Identifier: AGPL-3.0-only
// Deals and the pipeline (issue #2225, plan docs/plan/crm.md §4.1, §4.2 and §5, step K1): the org's one pipeline of
// ordered stages and the deals that sit in them. Owners, admins and members write; viewers read. Every command is R1
// and internal: it changes only the org's own records, and no agent runs one (the commands refuse a caller that is not
// a person, and no agent role writes ludy_crm).
//
// A deal's status is its stage's kind: moving it into a won or lost stage closes it, moving it back opens it again.
// An edit, a move or a delete sends the version the caller read, so a second person's save in between is refused instead
// of overwritten. The audit rows and the activity on the party's timeline hold ids, field names and stage kinds, never a
// stage name, a title, an amount or a lost reason (they may name a person, and audit rows outlive an erasure).
import { sql, type Nullable, type SelectQueryBuilder } from 'kysely';
import {
  CONVERSATION_LIST_MAX,
  DEAL_PAGE_SIZE,
  DEFAULT_PIPELINE_STAGES,
  LEAD_DEAL_DEFAULT_TITLE,
  REBALANCE_AT,
  REFERRAL_WON_ACTIVITY_KIND,
  keyBetween,
  spreadKeys,
  vietnamToday,
  zDealCreate,
  zDealCreateFromLead,
  zDealDelete,
  zDealListQuery,
  zDealMove,
  zDealRef,
  zDealUpdate,
  zId,
  zMcpDealUpdate,
  PARTY_SEARCH_LIMIT,
  zPartyDealsQuery,
  zPartySearchQuery,
  zPipelineSetupInput,
  zStageListQuery,
  type ConversationKind,
  type ConversationOther,
  type ConversationStatus,
  type Deal,
  type DealPage,
  type DealNextStepReason,
  type DealStageKind,
  type FilterAst,
  type PartyChoice,
  type PipelineStage,
} from '@ludy/kernel-contract';
import { assertAutomationActor, filterCondition, sortTerms } from '@ludy/kernel';
import { crmCustomFieldFilterResolver } from './custom-fields.ts';
import type { Database, MemberRole } from '@ludy/db';
import { z } from 'zod';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { evaluateAndIssueReferralRewardInTrx, revokeReferralRewardOnDealReopenInTrx } from './referrals.ts';
import { triggerEmailSequencesForCrm } from './email-sequence-trigger.ts';
import { DEAL_DEFAULT_SORT, dealFields, dealSortColumns, dealSortText, dealsAfter } from './deal-filter.ts';
import { closeNextSteps } from './next-steps.ts';
import { deriveSourceKindFromConversation, parseStoredAttributionJson, snapshotDealAttribution } from './attribution.ts';
import { assertSupportedCurrency, DEFAULT_CRM_CURRENCY, loadOrgBaseCurrency } from './org-currency.ts';
import { assertActivePipeline, ensureDefaultPipeline, lockPipelineOrg } from './pipelines.ts';
import { dealHasQuotes } from './quotes.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];

export type Reader = Pick<QueryContext, 'trx' | 'orgId' | 'actor' | 'role'>;

function userOf(actor: QueryContext['actor']): string {
  if (actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  return actor.userId;
}

const iso = (value: Date | string): string => new Date(value).toISOString();
const day = (value: Date | string | null): string | null => (value === null ? null : typeof value === 'string' ? value.slice(0, 10) : value.toISOString().slice(0, 10));

// ---------------------------------------------------------------------------------------------------------------
// Stages
// ---------------------------------------------------------------------------------------------------------------

export async function loadStages(ctx: Reader, pipelineId?: string | null): Promise<PipelineStage[]> {
  let q = ctx.trx
    .selectFrom('ludy_crm.pipeline_stage as s')
    .innerJoin('ludy_crm.pipeline as p', (j) => j.onRef('p.org_id', '=', 's.org_id').onRef('p.id', '=', 's.pipeline_id'))
    .select(['s.id', 's.pipeline_id', 's.name', 's.kind', 's.position', 's.win_probability'])
    .where('s.org_id', '=', ctx.orgId);
  if (pipelineId) {
    q = q.where('s.pipeline_id', '=', pipelineId).orderBy('s.position', 'asc').orderBy('s.id', 'asc');
  } else {
    q = q.orderBy(sql`(p.archived_at IS NOT NULL)`, 'asc').orderBy('p.position', 'asc').orderBy('s.position', 'asc').orderBy('s.id', 'asc');
  }
  const rows = await q.execute();
  return rows.map((r) => ({
    id: r.id,
    pipelineId: r.pipeline_id,
    name: r.name,
    kind: r.kind as DealStageKind,
    position: r.position,
    winProbability: stageWinProbability(r.kind as DealStageKind, r.name, r.win_probability),
  }));
}

// What the weighted forecast counts of a stage (#9551): Won is always 100 and Lost 0, whatever the column holds; an open
// stage the percent an owner or admin set, else (NULL: every stage is born unset, see the migration) the default of the
// default stage of that name, else 0.
export function stageWinProbability(kind: DealStageKind, name: string, stored: number | null): number {
  if (kind === 'won') return 100;
  if (kind === 'lost') return 0;
  if (stored !== null) return Math.min(100, Math.max(0, Math.trunc(stored)));
  return DEFAULT_PIPELINE_STAGES.find((s) => s.kind === 'open' && s.name === name)?.winProbability ?? 0;
}

// One lock per org for everything that places a deal or touches the pipeline (creating the defaults, creating a deal,
// moving one), taken before any deal row is locked: two moves into one crowded stage then never rebalance rows the other
// holds, and two creates never take the same sort key. It is held to the end of the transaction.
export async function lockPipeline(ctx: CommandContext): Promise<void> {
  await lockPipelineOrg(ctx);
}

// Creates the defaults for the org's default pipeline (or an explicit active pipeline) when it has no stages yet.
// Two first uses at once wait for each other on the pipeline lock, so the second sees the first one's stages.
export async function ensureStages(ctx: CommandContext, pipelineId?: string | null): Promise<PipelineStage[]> {
  await lockPipeline(ctx);
  let targetPipelineId: string;
  if (pipelineId) {
    const active = await assertActivePipeline(ctx, pipelineId);
    targetPipelineId = active.id;
  } else {
    targetPipelineId = await ensureDefaultPipeline(ctx);
  }
  const existing = await loadStages(ctx, targetPipelineId);
  if (existing.length > 0) return existing;
  await ctx.trx
    .insertInto('ludy_crm.pipeline_stage')
    .values(DEFAULT_PIPELINE_STAGES.map((s, i) => ({ org_id: ctx.orgId, pipeline_id: targetPipelineId, name: s.name, kind: s.kind, position: i + 1 })))
    .execute();
  const stages = await loadStages(ctx, targetPipelineId);
  ctx.audit({ pipelineId: targetPipelineId, stages: stages.length });
  return stages;
}

export const pipelineStages = defineQuery({
  name: 'crm.stage.list',
  input: zStageListQuery,
  access: ALL,
  // Opted in for member-scoped Vy daily briefings (ADR-0049 amendment, #5073) and render-time morning briefings (#5080).
  memberVy: { reads: [] },
  memberBriefing: { reads: [] },
  handler: async (ctx, input): Promise<PipelineStage[]> => loadStages(ctx, input.pipelineId),
});

export const pipelineSetup = defineCommand({
  name: 'crm.pipeline.setup',
  input: zPipelineSetupInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input): Promise<PipelineStage[]> => {
    userOf(ctx.actor);
    return ensureStages(ctx, input.pipelineId);
  },
});

// ---------------------------------------------------------------------------------------------------------------
// Deals
// ---------------------------------------------------------------------------------------------------------------

const COLUMNS = ['d.id', 'd.party_id', 'd.title', 'd.amount', 'd.currency', 'd.stage_id', 'd.expected_close', 'd.owner_user_id', 'd.lost_reason', 'd.closed_at', 'd.version', 'd.created_by', 'd.created_at', 'd.updated_at', 'd.actor_origin', 'd.tainted', 'd.referred_by_party_id', 'd.referred_by_origin', 'd.referral_won_at'] as const;

export interface Row {
  id: string;
  party_id: string;
  title: string;
  amount: string;
  currency: string;
  stage_id: string;
  expected_close: Date | string | null;
  owner_user_id: string | null;
  lost_reason: string | null;
  closed_at: Date | string | null;
  version: number;
  created_by: string;
  created_at: Date | string;
  updated_at: Date | string;
  actor_origin: string;
  tainted: boolean;
  referred_by_party_id: string | null;
  referred_by_party_name: string | null;
  referred_by_origin: string;
  referral_won_at: Date | string | null;
  party_name: string;
  pipeline_id: string;
  pipeline_name: string;
  stage_kind: string;
  // The deal's open next step, while it is not snoozed (#2381).
  follow_up_id: string | null;
  follow_up_reason: string | null;
  follow_up_since: Date | string | null;
  // The party the deal's party was marked a duplicate of, the end of the chain (CRM-15, #3294).
  keep_party_id: string | null;
  keep_party_name: string | null;
}

// Owners and admins delete any deal, a member the ones they made (the delete command enforces it); non-user actors (such as memberVy) never delete.
export const mayDelete = (ctx: Reader, createdBy: string): boolean =>
  ctx.actor.type === 'user' && (ctx.role === 'owner' || ctx.role === 'admin' || (ctx.role === 'member' && ctx.actor.userId === createdBy));

export function view(r: Row, canDelete: boolean): Deal {
  return {
    id: r.id,
    partyId: r.party_id,
    partyName: r.party_name,
    title: r.title,
    amount: r.amount,
    currency: r.currency,
    pipelineId: r.pipeline_id,
    pipelineName: r.pipeline_name,
    stageId: r.stage_id,
    stageKind: r.stage_kind as DealStageKind,
    expectedClose: day(r.expected_close),
    ownerUserId: r.owner_user_id,
    lostReason: r.lost_reason,
    closedAt: r.closed_at === null ? null : iso(r.closed_at),
    version: r.version,
    canDelete,
    followUp: r.follow_up_id === null ? null : { id: r.follow_up_id, reason: r.follow_up_reason as DealNextStepReason, sinceOn: day(r.follow_up_since) ?? '' },
    partyDuplicateOf: r.keep_party_id === null ? null : { id: r.keep_party_id, name: r.keep_party_name ?? '' },
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
    actorOrigin: r.actor_origin as 'ui' | 'mcp',
    tainted: r.tainted,
    referredByPartyId: r.referred_by_party_id,
    referredByPartyName: r.referred_by_party_name,
    referredByOrigin: (r.referred_by_origin === 'mcp' ? 'mcp' : 'ui') as 'ui' | 'mcp',
    referralWonAt: r.referral_won_at === null ? null : iso(r.referral_won_at),
  };
}

// How far a duplicate chain is followed: the database refuses to build one (PARTY_DUPLICATE_CHAIN), so the walk is a guard that ends at the kept party and never loops.
const DUPLICATE_CHAIN_MAX = 10;

export type DealBaseDb = Database & {
  d: Database['ludy_crm.deal'];
  p: Database['ludy_kernel.party'];
  rp: Nullable<Database['ludy_kernel.party']>;
  s: Database['ludy_crm.pipeline_stage'];
  pl: Database['ludy_crm.pipeline'];
  n: Nullable<Database['ludy_crm.deal_next_step']>;
  k: Nullable<unknown>;
};

export function base(ctx: Reader): SelectQueryBuilder<DealBaseDb, 'd' | 'p' | 'rp' | 's' | 'pl' | 'n' | 'k', Row> {
  return ctx.trx
    .selectFrom('ludy_crm.deal as d')
    .innerJoin('ludy_kernel.party as p', (j) => j.onRef('p.org_id', '=', 'd.org_id').onRef('p.id', '=', 'd.party_id'))
    .leftJoin('ludy_kernel.party as rp', (j) => j.onRef('rp.org_id', '=', 'd.org_id').onRef('rp.id', '=', 'd.referred_by_party_id'))
    .innerJoin('ludy_crm.pipeline_stage as s', (j) => j.onRef('s.org_id', '=', 'd.org_id').onRef('s.id', '=', 'd.stage_id'))
    .innerJoin('ludy_crm.pipeline as pl', (j) => j.onRef('pl.org_id', '=', 's.org_id').onRef('pl.id', '=', 's.pipeline_id'))
    // The open next step of the deal (at most one, by index) unless it is snoozed: the badge "Cần theo dõi".
    .leftJoin('ludy_crm.deal_next_step as n', (j) =>
      j.onRef('n.org_id', '=', 'd.org_id').onRef('n.deal_id', '=', 'd.id').on('n.status', '=', 'open').on(sql<boolean>`(n.snoozed_until IS NULL OR n.snoozed_until <= now())`),
    )
    // The party the deal's party was marked a duplicate of: follow duplicate_of to the end of the chain (one row, none for a party that is not a duplicate), inside the org.
    .leftJoin(
      sql`LATERAL (
        WITH RECURSIVE chain(id, name, duplicate_of, depth) AS (
          SELECT x.id, x.name, x.duplicate_of, 1 FROM ludy_kernel.party x WHERE x.org_id = d.org_id AND x.id = p.duplicate_of
          UNION ALL
          SELECT y.id, y.name, y.duplicate_of, c.depth + 1 FROM chain c JOIN ludy_kernel.party y ON y.org_id = d.org_id AND y.id = c.duplicate_of WHERE c.depth < ${sql.lit(DUPLICATE_CHAIN_MAX)}
        )
        SELECT id, name FROM chain ORDER BY depth DESC LIMIT 1
      )`.as('k'),
      (j) => j.on(sql<boolean>`true`),
    )
    .select([...COLUMNS, 'p.name as party_name', 'rp.name as referred_by_party_name', 's.pipeline_id as pipeline_id', 'pl.name as pipeline_name', 's.kind as stage_kind', 'n.id as follow_up_id', 'n.reason as follow_up_reason', 'n.since_on as follow_up_since', sql<string | null>`k.id`.as('keep_party_id'), sql<string | null>`k.name`.as('keep_party_name')])
    .where('d.org_id', '=', ctx.orgId);
}

async function loadView(ctx: Reader, dealId: string): Promise<Deal> {
  const row = await base(ctx).where('d.id', '=', dealId).executeTakeFirst();
  if (!row) throw new DomainError('DEAL_NOT_FOUND', 404, 'Không tìm thấy cơ hội này');
  return view(row, mayDelete(ctx, row.created_by));
}

const notFound = () => new DomainError('DEAL_NOT_FOUND', 404, 'Không tìm thấy cơ hội này');
const stale = () => new DomainError('STALE_VERSION', 409, 'Cơ hội này vừa được người khác sửa; hãy mở lại để xem bản mới');

async function assertParty(ctx: CommandContext, partyId: string): Promise<string> {
  const party = await ctx.trx.selectFrom('ludy_kernel.party').select(['id', 'name']).where('org_id', '=', ctx.orgId).where('id', '=', partyId).executeTakeFirst();
  if (!party) throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ hoặc công ty này');
  return party.name;
}

// Validates optional deal referrer (#8184): must exist in the same org, not be erased, and not be the deal's own customer (directly or through duplicate merge).
async function assertReferrer(ctx: CommandContext, partyId: string, referredByPartyId: string | null | undefined): Promise<void> {
  if (referredByPartyId === null || referredByPartyId === undefined) return;
  if (referredByPartyId === partyId) {
    throw new DomainError('DEAL_REFERRER_SAME_AS_CUSTOMER', 422, 'Người giới thiệu không thể là chính khách hàng của cơ hội này');
  }
  const rows = await ctx.trx
    .selectFrom('ludy_kernel.party')
    .select(['id', 'duplicate_of', 'erased_at'])
    .where('org_id', '=', ctx.orgId)
    .where('id', 'in', [partyId, referredByPartyId])
    .execute();
  const ref = rows.find((r) => r.id === referredByPartyId);
  if (!ref || ref.erased_at !== null) {
    throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ người giới thiệu này');
  }
  const cust = rows.find((r) => r.id === partyId);
  const custCanonical = cust?.duplicate_of ?? partyId;
  const refCanonical = ref.duplicate_of ?? referredByPartyId;
  if (custCanonical === refCanonical) {
    throw new DomainError('DEAL_REFERRER_SAME_AS_CUSTOMER', 422, 'Người giới thiệu không thể là chính khách hàng của cơ hội này');
  }
}

export async function assertOwner(ctx: CommandContext, userId: string | null): Promise<void> {
  if (userId === null) return;
  const member = await ctx.trx.selectFrom('ludy_kernel.tenant_member').select('user_id').where('org_id', '=', ctx.orgId).where('user_id', '=', userId).executeTakeFirst();
  if (!member) throw new DomainError('DEAL_OWNER_INVALID', 422, 'Người phụ trách phải là thành viên của tổ chức');
}

// Once a deal has a confirmed sales order, only an owner or admin may change its owner_user_id (#11017, #11073).
export async function assertDealOwnersNotLockedByOrder(ctx: CommandContext, dealIds: readonly string[]): Promise<void> {
  if (dealIds.length === 0) return;
  if (ctx.role === 'owner' || ctx.role === 'admin') return;
  let q = ctx.trx
    .selectFrom('ludy_crm.sales_order')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('status', '=', 'confirmed');
  if (dealIds.length === 1) {
    q = q.where('deal_id', '=', dealIds[0]!);
  } else {
    q = q.where(sql<boolean>`deal_id = ANY(${[...dealIds]}::uuid[])`);
  }
  const confirmedOrder = await q.limit(1).executeTakeFirst();
  if (confirmedOrder) {
    throw new DomainError(
      'DEAL_OWNER_LOCKED_BY_ORDER',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên mới được đổi người phụ trách sau khi cơ hội đã có đơn hàng xác nhận',
    );
  }
}

// The stage's keys in order, for placing a deal between two others.
async function stageKeys(ctx: CommandContext, stageId: string, except: string | null): Promise<{ id: string; sort_key: string }[]> {
  let q = ctx.trx.selectFrom('ludy_crm.deal').select(['id', 'sort_key']).where('org_id', '=', ctx.orgId).where('stage_id', '=', stageId);
  if (except) q = q.where('id', '<>', except);
  return q.orderBy('sort_key').orderBy('id').execute();
}

async function rebalance(ctx: CommandContext, rows: { id: string; sort_key: string }[]): Promise<{ id: string; sort_key: string }[]> {
  const keys = spreadKeys(rows.length);
  const next = rows.map((r, i) => ({ id: r.id, sort_key: keys[i] as string }));
  for (const r of next) await ctx.trx.updateTable('ludy_crm.deal').set({ sort_key: r.sort_key }).where('org_id', '=', ctx.orgId).where('id', '=', r.id).execute();
  return next;
}

// A key for a deal placed after `afterId`, before `beforeId`, or at the end of the stage, under the pipeline lock. A
// stage whose neighbours share a key, or whose keys have grown long, is given fresh keys first.
async function keyFor(ctx: CommandContext, stageId: string, except: string | null, beforeId: string | null, afterId: string | null): Promise<string> {
  let rows = await stageKeys(ctx, stageId, except);
  const around = (list: typeof rows): [string | null, string | null] => {
    if (afterId) {
      const i = list.findIndex((r) => r.id === afterId);
      if (i < 0) throw new DomainError('DEAL_NEIGHBOUR_INVALID', 422, 'Cơ hội đứng cạnh không còn ở giai đoạn này');
      return [list[i]!.sort_key, list[i + 1]?.sort_key ?? null];
    }
    if (beforeId) {
      const i = list.findIndex((r) => r.id === beforeId);
      if (i < 0) throw new DomainError('DEAL_NEIGHBOUR_INVALID', 422, 'Cơ hội đứng cạnh không còn ở giai đoạn này');
      return [list[i - 1]?.sort_key ?? null, list[i]!.sort_key];
    }
    return [list.at(-1)?.sort_key ?? null, null];
  };
  let [lo, hi] = around(rows);
  if ((lo !== null && hi !== null && lo >= hi) || (lo !== null && lo.length > REBALANCE_AT) || (hi !== null && hi.length > REBALANCE_AT)) {
    rows = await rebalance(ctx, rows);
    [lo, hi] = around(rows);
  }
  return keyBetween(lo, hi);
}

async function stageOf(
  ctx: CommandContext,
  stageId: string,
): Promise<{ id: string; pipelineId: string; name: string; kind: DealStageKind; pipelineArchivedAt: Date | string | null }> {
  const stage = await ctx.trx
    .selectFrom('ludy_crm.pipeline_stage as s')
    .innerJoin('ludy_crm.pipeline as pl', (j) => j.onRef('pl.org_id', '=', 's.org_id').onRef('pl.id', '=', 's.pipeline_id'))
    .select(['s.id', 's.pipeline_id', 's.name', 's.kind', 'pl.archived_at'])
    .where('s.org_id', '=', ctx.orgId)
    .where('s.id', '=', stageId)
    .executeTakeFirst();
  if (!stage) throw new DomainError('STAGE_NOT_FOUND', 404, 'Không tìm thấy giai đoạn này');
  return {
    id: stage.id,
    pipelineId: stage.pipeline_id,
    name: stage.name,
    kind: stage.kind as DealStageKind,
    pipelineArchivedAt: stage.archived_at,
  };
}

// Amounts as the column stores them, so "1500000" and "1500000.00" compare equal.
const money2 = (v: string): string => {
  const [whole = '0', frac = ''] = v.split('.');
  return `${whole.replace(/^0+(?=\d)/, '')}.${(frac + '00').slice(0, 2)}`;
};
const oneLine = (value: string): string => value.replace(/\s+/g, ' ').trim();

export const dealCreate = defineCommand({
  name: 'crm.deal.create',
  input: zDealCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input): Promise<Deal> => {
    const userId = userOf(ctx.actor);
    const title = oneLine(input.title);
    if (!title) throw new DomainError('INVALID_DEAL_TITLE', 422, 'Tên cơ hội không được để trống');
    await assertParty(ctx, input.partyId);
    const referredByPartyId = input.referredByPartyId ?? null;
    await assertReferrer(ctx, input.partyId, referredByPartyId);
    const owner = input.ownerUserId === undefined ? userId : input.ownerUserId;
    await assertOwner(ctx, owner);
    let stage: { id: string; pipelineId: string; kind: DealStageKind };
    if (input.stageId) {
      await lockPipeline(ctx);
      const target = await stageOf(ctx, input.stageId);
      if (input.pipelineId && target.pipelineId !== input.pipelineId) {
        throw new DomainError('STAGE_PIPELINE_MISMATCH', 422, 'Giai đoạn không thuộc quy trình bán hàng đã chọn');
      }
      if (target.pipelineArchivedAt !== null) {
        throw new DomainError('PIPELINE_ARCHIVED', 422, 'Không thể tạo cơ hội trong quy trình bán hàng đã lưu trữ');
      }
      stage = target;
    } else {
      const stages = await ensureStages(ctx, input.pipelineId ?? null);
      const firstOpen = stages.find((s) => s.kind === 'open');
      if (!firstOpen || !firstOpen.pipelineId) throw new DomainError('STAGE_NOT_FOUND', 404, 'Không tìm thấy giai đoạn này');
      stage = { id: firstOpen.id, pipelineId: firstOpen.pipelineId, kind: firstOpen.kind };
    }
    if (stage.kind !== 'open') throw new DomainError('DEAL_STAGE_CLOSED', 422, 'Cơ hội mới chỉ tạo ở một giai đoạn đang mở');
    const currency = input.currency !== undefined
      ? await assertSupportedCurrency(ctx, input.currency)
      : await loadOrgBaseCurrency(ctx);
    const sortKey = await keyFor(ctx, stage.id, null, null, null);
    const row = await ctx.trx
      .insertInto('ludy_crm.deal')
      .values({
        org_id: ctx.orgId,
        party_id: input.partyId,
        title,
        amount: input.amount,
        currency,
        stage_id: stage.id,
        sort_key: sortKey,
        expected_close: input.expectedClose,
        owner_user_id: owner,
        referred_by_party_id: referredByPartyId,
        created_by: userId,
        created_at: ctx.now,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await ctx.trx
      .insertInto('ludy_crm.deal_stage_history')
      .values({
        org_id: ctx.orgId,
        deal_id: row.id,
        from_stage_id: null,
        to_stage_id: stage.id,
        changed_by: userId,
        changed_at: ctx.now,
      })
      .execute();
    if (ctx.actor.type !== 'agent' && !(ctx.actor.type === 'user' && ctx.actor.mcp !== undefined)) {
      await snapshotDealAttribution(ctx, { dealId: row.id, partyId: input.partyId });
    }
    ctx.audit({ dealId: row.id, partyId: input.partyId, pipelineId: stage.pipelineId, stageId: stage.id, ownerUserId: owner, currency, ...(referredByPartyId ? { referredByPartyId } : {}) });
    await ctx.activity('kernel.party', input.partyId, 'deal.created', 'Tạo cơ hội bán hàng');
    return loadView(ctx, row.id);
  },
});

export const dealUpdate = defineCommand({
  name: 'crm.deal.update',
  input: zDealUpdate,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'crm.deal', id: input.dealId }),
  handler: async (ctx, input): Promise<Deal> => {
    const userId = userOf(ctx.actor);
    const title = oneLine(input.title);
    if (!title) throw new DomainError('INVALID_DEAL_TITLE', 422, 'Tên cơ hội không được để trống');
    const before = await ctx.trx
      .selectFrom('ludy_crm.deal')
      .select(['id', 'party_id', 'title', 'amount', 'expected_close', 'owner_user_id', 'referred_by_party_id', 'version'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.dealId)
      .forUpdate()
      .executeTakeFirst();
    if (!before) throw notFound();
    if (before.version !== input.version) throw stale();
    if (input.partyId !== before.party_id) await assertParty(ctx, input.partyId);
    const nextReferrer = input.referredByPartyId === undefined ? before.referred_by_party_id : input.referredByPartyId;
    if (nextReferrer !== null && (nextReferrer !== before.referred_by_party_id || input.partyId !== before.party_id)) {
      await assertReferrer(ctx, input.partyId, nextReferrer);
    }
    if (input.ownerUserId !== before.owner_user_id) {
      await assertDealOwnersNotLockedByOrder(ctx, [input.dealId]);
      await assertOwner(ctx, input.ownerUserId);
    }
    const titleChanged = title !== before.title;
    await ctx.trx
      .updateTable('ludy_crm.deal')
      .set({
        party_id: input.partyId,
        title,
        amount: input.amount,
        expected_close: input.expectedClose,
        owner_user_id: input.ownerUserId,
        referred_by_party_id: nextReferrer,
        version: before.version + 1,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.dealId)
      .execute();
    // An edit is a change: the stale-deal rule's open next step for this deal is moot.
    await closeNextSteps(ctx, input.dealId, 'deal_edited');
    // Field names only: the title may name a person.
    const changed: string[] = [];
    if (titleChanged) changed.push('title');
    if (money2(input.amount) !== money2(before.amount)) changed.push('amount');
    if (input.expectedClose !== day(before.expected_close)) changed.push('expectedClose');
    if (input.ownerUserId !== before.owner_user_id) changed.push('ownerUserId');
    if (input.partyId !== before.party_id) changed.push('partyId');
    if (nextReferrer !== before.referred_by_party_id) changed.push('referredByPartyId');
    ctx.audit({ dealId: input.dealId, partyId: input.partyId, changed });
    return loadView(ctx, input.dealId);
  },
});

// The edit of a deal by a connected AI app (#6624, #8184, epic #3857; ADR-0051 decisions 2, 10 and 11):
// - On an open deal THIS grant made (`ai_grant_id` matches): edits title, amount, expectedClose, and referredByPartyId.
// - On any open deal whose referrer is currently empty: allows filling referredByPartyId only (marked tainted & referred_by_origin = 'mcp'), never overwriting a person's existing referrer or touching other fields.
export const dealUpdateByGrant = async (ctx: CommandContext, input: z.infer<typeof zMcpDealUpdate>): Promise<Deal> => {
  if (ctx.actor.type !== 'user' || !ctx.actor.mcp) throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP mới dùng được lệnh này');
  const userId = userOf(ctx.actor);
  const row = await ctx.trx
    .selectFrom('ludy_crm.deal')
    .select(['party_id', 'title', 'amount', 'expected_close', 'owner_user_id', 'referred_by_party_id', 'closed_at', 'actor_origin', 'ai_grant_id', 'version'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', input.dealId)
    // Locked like `crm.deal.update` locks it, so a concurrent change of the deal waits here and the answer below is about the row as it will be written.
    .forUpdate()
    .executeTakeFirst();
  if (!row) throw notFound();
  const isOwnMcpDeal = row.actor_origin === 'mcp' && row.ai_grant_id === ctx.actor.mcp.grantId;
  const editsCoreFields = input.title !== undefined || input.amount !== undefined || input.expectedClose !== undefined;
  if (!isOwnMcpDeal) {
    if (editsCoreFields) {
      throw new DomainError('DEAL_NOT_EDITABLE', 403, 'Chỉ sửa được cơ hội do chính kết nối này tạo', { dealId: input.dealId });
    }
    if (row.closed_at !== null) throw new DomainError('DEAL_CLOSED', 409, 'Cơ hội đã đóng nên không sửa được', { dealId: input.dealId });
    if (input.referredByPartyId === undefined || input.referredByPartyId === null || row.referred_by_party_id !== null) {
      throw new DomainError('DEAL_NOT_EDITABLE', 403, 'Chỉ đặt người giới thiệu cho cơ hội chưa có người giới thiệu', { dealId: input.dealId });
    }
    if (row.version !== input.version) throw stale();
    await assertReferrer(ctx, row.party_id, input.referredByPartyId);
    await ctx.trx
      .updateTable('ludy_crm.deal')
      .set({ referred_by_party_id: input.referredByPartyId, version: row.version + 1, updated_by: userId, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.dealId)
      .execute();
    await closeNextSteps(ctx, input.dealId, 'deal_edited');
    ctx.audit({ dealId: input.dealId, partyId: row.party_id, changed: ['referredByPartyId'] });
    return loadView(ctx, input.dealId);
  }
  if (row.closed_at !== null) throw new DomainError('DEAL_CLOSED', 409, 'Cơ hội đã đóng nên không sửa được', { dealId: input.dealId });
  const title = input.title ?? row.title;
  const amount = input.amount ?? money2(row.amount);
  const expectedClose = input.expectedClose === undefined ? day(row.expected_close) : input.expectedClose;
  const referredByPartyId = input.referredByPartyId === undefined ? row.referred_by_party_id : input.referredByPartyId;
  // An edit that names the stored values changes nothing: answer with the deal as it is (after the same version check) and write nothing, so the database never sees an update with no guarded column changed and
  // answers it as a forbidden one. The title is compared as `crm.deal.update` will store it.
  if (oneLine(title) === row.title && money2(amount) === money2(row.amount) && expectedClose === day(row.expected_close) && referredByPartyId === row.referred_by_party_id) {
    if (row.version !== input.version) throw stale();
    return loadView(ctx, input.dealId);
  }
  return dealUpdate.handler(ctx, { dealId: input.dealId, version: input.version, partyId: row.party_id, title, amount, expectedClose, ownerUserId: row.owner_user_id, referredByPartyId });
};

export const dealMove = defineCommand({
  name: 'crm.deal.move',
  input: zDealMove,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'crm.deal', id: input.dealId }),
  handler: async (ctx, input): Promise<Deal> => {
    const userId = userOf(ctx.actor);
    await lockPipeline(ctx);
    const before = await ctx.trx
      .selectFrom('ludy_crm.deal as d')
      .innerJoin('ludy_crm.pipeline_stage as s', (j) => j.onRef('s.org_id', '=', 'd.org_id').onRef('s.id', '=', 'd.stage_id'))
      .select(['d.id', 'd.party_id', 'd.stage_id', 'd.amount', 'd.currency', 'd.closed_at', 'd.referred_by_party_id', 'd.referral_won_at', 'd.version', 's.kind as stage_kind', 's.name as stage_name'])
      .where('d.org_id', '=', ctx.orgId)
      .where('d.id', '=', input.dealId)
      .forUpdate('d')
      .executeTakeFirst();
    if (!before) throw notFound();
    if (before.version !== input.version) throw stale();
    const stage = await stageOf(ctx, input.stageId);
    if (stage.pipelineArchivedAt !== null) {
      throw new DomainError('PIPELINE_ARCHIVED', 422, 'Không thể chuyển cơ hội vào quy trình bán hàng đã lưu trữ');
    }
    const closing = stage.kind !== 'open';
    const sameStage = stage.id === before.stage_id;
    const sameClosedKind = closing && stage.kind === before.stage_kind;
    const normalizedLostReason = input.lostReason ? oneLine(input.lostReason) || null : null;
    const firstReferralWon = stage.kind === 'won' && before.referred_by_party_id !== null && before.referral_won_at === null;
    if (input.lostReason && stage.kind !== 'lost') throw new DomainError('DEAL_LOST_REASON_INVALID', 422, 'Lý do chỉ ghi khi chuyển cơ hội sang giai đoạn thua');
    const sortKey = await keyFor(ctx, stage.id, input.dealId, input.beforeDealId ?? null, input.afterDealId ?? null);
    await ctx.trx
      .updateTable('ludy_crm.deal')
      .set({
        stage_id: stage.id,
        sort_key: sortKey,
        // Moving within the same closed kind (reordering inside a Won/Lost stage or moving won-to-won / lost-to-lost
        // across pipelines) preserves closed_at so historical revenue attribution does not shift months, and keeps the
        // existing lost_reason unless the caller supplies a replacement.
        ...(sameClosedKind
          ? {
              ...(before.closed_at === null ? { closed_at: ctx.now } : {}),
              ...(normalizedLostReason !== null ? { lost_reason: normalizedLostReason } : {}),
            }
          : {
              closed_at: closing ? ctx.now : null,
              lost_reason: stage.kind === 'lost' ? normalizedLostReason : null,
            }),
        ...(firstReferralWon ? { referral_won_at: ctx.now } : {}),
        version: before.version + 1,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.dealId)
      .execute();
    if (!sameStage) {
      await ctx.trx
        .insertInto('ludy_crm.deal_stage_history')
        .values({
          org_id: ctx.orgId,
          deal_id: input.dealId,
          from_stage_id: before.stage_id,
          to_stage_id: stage.id,
          changed_by: userId,
          changed_at: ctx.now,
        })
        .execute();
    }
    // A move (or a close, won or lost) is a change too.
    await closeNextSteps(ctx, input.dealId, closing ? 'deal_closed' : 'deal_moved');
    ctx.audit({
      dealId: input.dealId,
      partyId: before.party_id,
      fromStageId: before.stage_id,
      toStageId: stage.id,
      status: stage.kind,
      ...(firstReferralWon && before.referred_by_party_id ? { referralWon: true, referredByPartyId: before.referred_by_party_id } : {}),
    });
    if (stage.id !== before.stage_id) {
      const enteredClosedKind = !sameClosedKind && (stage.kind === 'won' || stage.kind === 'lost');
      const kind = enteredClosedKind ? (stage.kind === 'won' ? 'deal.won' : 'deal.lost') : 'deal.stage_changed';
      const summary = enteredClosedKind
        ? stage.kind === 'won'
          ? 'Cơ hội đã thắng'
          : 'Cơ hội đã thua'
        : 'Chuyển cơ hội sang giai đoạn khác';
      await ctx.activity('kernel.party', before.party_id, kind, summary);
      if (enteredClosedKind) {
        await triggerEmailSequencesForCrm(ctx, {
          triggerKind: stage.kind === 'won' ? 'deal_won' : 'deal_lost',
          partyIds: [before.party_id],
          stageId: stage.id,
        });
      }
    }
    if (firstReferralWon && before.referred_by_party_id !== null) {
      await ctx.activity('kernel.party', before.referred_by_party_id, REFERRAL_WON_ACTIVITY_KIND, 'Cơ hội được giới thiệu đã thắng');
    }
    if (before.stage_kind === 'won' && stage.kind !== 'won') {
      await revokeReferralRewardOnDealReopenInTrx(ctx, { dealId: input.dealId, userId });
    }
    if (!sameClosedKind && stage.kind === 'won') {
      // Won deals always emit a non-purchase Lead milestone (value 0) so actual collected revenue
      // is attributed solely by `crm.sales_order.paid` without ever double-counting Purchase (#13108).
      // Emit only for human browser or system actors: MCP/extension/memberVy contexts cannot write outbox_event.
      const canEmitWonEvent =
        ctx.actor.type === 'system' ||
        (ctx.actor.type === 'user' &&
          !ctx.actor.mcp &&
          !ctx.actor.extension &&
          !ctx.actor.bot &&
          !ctx.agent &&
          !ctx.memberVy &&
          !ctx.memberBriefing);
      if (canEmitWonEvent) {
        await ctx.emit('crm.deal.won', {
          deal_id: input.dealId,
          party_id: before.party_id,
          value_amount: '0',
          currency: before.currency,
          won_at: ctx.now.toISOString(),
        });
      }
      if (before.amount !== null && money(before.amount).gt(0)) {
        const linkedOrder = await ctx.trx
          .selectFrom('ludy_crm.sales_order')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('deal_id', '=', input.dealId)
          .where('status', '=', 'confirmed')
          .limit(1)
          .executeTakeFirst();
        if (!linkedOrder) {
          await evaluateAndIssueReferralRewardInTrx(ctx, {
            sourceKind: 'deal',
            dealId: input.dealId,
            partyId: before.party_id,
            amount: money(before.amount).toFixed(),
            currency: before.currency,
            referredByPartyId: before.referred_by_party_id,
            userId,
          });
        }
      }
    }
    if (stage.id !== before.stage_id) {
      const canEmitStageChanged =
        ctx.actor.type === 'system' ||
        (ctx.actor.type === 'user' &&
          !ctx.actor.mcp &&
          !ctx.actor.extension &&
          !ctx.actor.bot &&
          !ctx.agent &&
          !ctx.memberVy &&
          !ctx.memberBriefing);
      if (canEmitStageChanged) {
        await ctx.emit('crm.deal.stage_changed', {
          dealId: input.dealId,
          partyId: before.party_id,
          stageId: stage.id,
          toStageId: stage.id,
          fromStageId: before.stage_id,
          stageKind: stage.kind,
        });
      }
    }
    return loadView(ctx, input.dealId);
  },
});

// SystemActor flow action adapter (#13408, docs/plan/ludy-flows.md §6.1): moves a deal to a target stage on behalf
// of a live verified actingUserId without calling user-only crm.deal.move. Emits crm.deal.won or crm.deal.stage_changed
// so loop/lineage tracking captures chained flow triggers.
export const flowMoveDeal = defineCommand({
  name: 'crm.flow.move_deal',
  input: z.strictObject({
    actingUserId: zId,
    flowId: zId,
    flowRunId: zId,
    dealId: zId,
    stageId: zId,
    lostReason: z.string().trim().max(500).nullable().optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'crm.deal', id: input.dealId }),
  handler: async (ctx, input): Promise<{ dealId: string; stageId: string; stageKind: DealStageKind }> => {
    await assertAutomationActor(ctx, input.actingUserId, ['owner', 'admin', 'member']);
    await lockPipeline(ctx);
    const before = await ctx.trx
      .selectFrom('ludy_crm.deal as d')
      .innerJoin('ludy_crm.pipeline_stage as s', (j) => j.onRef('s.org_id', '=', 'd.org_id').onRef('s.id', '=', 'd.stage_id'))
      .select(['d.id', 'd.party_id', 'd.stage_id', 'd.amount', 'd.currency', 'd.closed_at', 'd.referred_by_party_id', 'd.referral_won_at', 'd.version', 's.kind as stage_kind'])
      .where('d.org_id', '=', ctx.orgId)
      .where('d.id', '=', input.dealId)
      .forUpdate('d')
      .executeTakeFirst();
    if (!before) throw notFound();
    const stage = await stageOf(ctx, input.stageId);
    if (stage.pipelineArchivedAt !== null) {
      throw new DomainError('PIPELINE_ARCHIVED', 422, 'Không thể chuyển cơ hội vào quy trình bán hàng đã lưu trữ');
    }
    const closing = stage.kind !== 'open';
    const sameStage = stage.id === before.stage_id;
    const sameClosedKind = closing && stage.kind === before.stage_kind;
    const normalizedLostReason = input.lostReason ? oneLine(input.lostReason) || null : null;
    if (normalizedLostReason && stage.kind !== 'lost') {
      throw new DomainError('DEAL_LOST_REASON_INVALID', 422, 'Lý do chỉ ghi khi chuyển cơ hội sang giai đoạn thua');
    }
    const firstReferralWon = stage.kind === 'won' && before.referred_by_party_id !== null && before.referral_won_at === null;
    const sortKey = await keyFor(ctx, stage.id, input.dealId, null, null);
    await ctx.trx
      .updateTable('ludy_crm.deal')
      .set({
        stage_id: stage.id,
        sort_key: sortKey,
        ...(sameClosedKind
          ? {
              ...(before.closed_at === null ? { closed_at: ctx.now } : {}),
              ...(normalizedLostReason !== null ? { lost_reason: normalizedLostReason } : {}),
            }
          : {
              closed_at: closing ? ctx.now : null,
              lost_reason: stage.kind === 'lost' ? normalizedLostReason : null,
            }),
        ...(firstReferralWon ? { referral_won_at: ctx.now } : {}),
        version: before.version + 1,
        updated_by: input.actingUserId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.dealId)
      .execute();
    if (!sameStage) {
      await ctx.trx
        .insertInto('ludy_crm.deal_stage_history')
        .values({
          org_id: ctx.orgId,
          deal_id: input.dealId,
          from_stage_id: before.stage_id,
          to_stage_id: stage.id,
          changed_by: input.actingUserId,
          changed_at: ctx.now,
        })
        .execute();
    }
    await closeNextSteps(ctx, input.dealId, closing ? 'deal_closed' : 'deal_moved');
    ctx.audit({
      dealId: input.dealId,
      partyId: before.party_id,
      fromStageId: before.stage_id,
      toStageId: stage.id,
      status: stage.kind,
      flowId: input.flowId,
      flowRunId: input.flowRunId,
      actingUserId: input.actingUserId,
    });
    if (!sameStage) {
      const enteredClosedKind = !sameClosedKind && (stage.kind === 'won' || stage.kind === 'lost');
      const kind = enteredClosedKind ? (stage.kind === 'won' ? 'deal.won' : 'deal.lost') : 'deal.stage_changed';
      const summary = enteredClosedKind
        ? stage.kind === 'won'
          ? 'Cơ hội đã thắng'
          : 'Cơ hội đã thua'
        : 'Chuyển cơ hội sang giai đoạn khác';
      await ctx.activity('kernel.party', before.party_id, kind, summary);
      if (enteredClosedKind) {
        await triggerEmailSequencesForCrm(ctx, {
          triggerKind: stage.kind === 'won' ? 'deal_won' : 'deal_lost',
          partyIds: [before.party_id],
          stageId: stage.id,
        });
      }
    }
    if (before.stage_kind === 'won' && stage.kind !== 'won') {
      await revokeReferralRewardOnDealReopenInTrx(ctx, { dealId: input.dealId, userId: input.actingUserId });
    }
    if (!sameClosedKind && stage.kind === 'won') {
      await ctx.emit('crm.deal.won', {
        deal_id: input.dealId,
        party_id: before.party_id,
        value_amount: '0',
        currency: before.currency,
        won_at: ctx.now.toISOString(),
      });
      if (before.amount !== null && money(before.amount).gt(0)) {
        const linkedOrder = await ctx.trx
          .selectFrom('ludy_crm.sales_order')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('deal_id', '=', input.dealId)
          .where('status', '=', 'confirmed')
          .limit(1)
          .executeTakeFirst();
        if (!linkedOrder) {
          await evaluateAndIssueReferralRewardInTrx(ctx, {
            sourceKind: 'deal',
            dealId: input.dealId,
            partyId: before.party_id,
            amount: money(before.amount).toFixed(),
            currency: before.currency,
            referredByPartyId: before.referred_by_party_id,
            userId: input.actingUserId,
          });
        }
      }
    }
    if (!sameStage) {
      await ctx.emit('crm.deal.stage_changed', {
        dealId: input.dealId,
        partyId: before.party_id,
        stageId: stage.id,
        toStageId: stage.id,
        fromStageId: before.stage_id,
        stageKind: stage.kind,
      });
    }
    return { dealId: input.dealId, stageId: stage.id, stageKind: stage.kind };
  },
});

export const dealDelete = defineCommand({
  name: 'crm.deal.delete',
  input: zDealDelete,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'crm.deal', id: input.dealId }),
  handler: async (ctx, input): Promise<{ dealId: string; deleted: true }> => {
    const userId = userOf(ctx.actor);
    const deal = await ctx.trx.selectFrom('ludy_crm.deal').select(['id', 'party_id', 'created_by', 'version']).where('org_id', '=', ctx.orgId).where('id', '=', input.dealId).forUpdate().executeTakeFirst();
    if (!deal) throw notFound();
    // A member deletes the deals they created; owners and admins any.
    if (ctx.role === 'member' && deal.created_by !== userId) throw new DomainError('DEAL_DELETE_FORBIDDEN', 403, 'Bạn chỉ xóa được cơ hội do chính mình tạo');
    if (deal.version !== input.version) throw stale();
    // A quote the customer holds is a document: a deal with one is kept (plan docs/plan/crm-quotes.md 4.1).
    if (await dealHasQuotes(ctx, input.dealId)) throw new DomainError('DEAL_HAS_QUOTES', 409, 'Cơ hội này đã có báo giá nên không xóa được');
    // A deal linked to a recurring retainer (source or renewal cycle) is kept so retainer history stays intact (#12304).
    const linkedRetainer = await ctx.trx
      .selectFrom('ludy_crm.retainer')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('source_deal_id', '=', input.dealId)
      .limit(1)
      .executeTakeFirst();
    const linkedCycle = linkedRetainer
      ? null
      : await ctx.trx
          .selectFrom('ludy_crm.retainer_cycle')
          .select(['id'])
          .where('org_id', '=', ctx.orgId)
          .where('renewal_deal_id', '=', input.dealId)
          .limit(1)
          .executeTakeFirst();
    if (linkedRetainer || linkedCycle) {
      throw new DomainError('DEAL_HAS_RETAINER', 409, 'Cơ hội này đang gắn với lịch gia hạn định kỳ nên không xóa được');
    }
    await ctx.trx.deleteFrom('ludy_crm.deal').where('org_id', '=', ctx.orgId).where('id', '=', input.dealId).execute();
    ctx.audit({ dealId: input.dealId, partyId: deal.party_id });
    await ctx.activity('kernel.party', deal.party_id, 'deal.deleted', 'Xóa một cơ hội bán hàng');
    return { dealId: input.dealId, deleted: true };
  },
});

export const dealGet = defineQuery({
  name: 'crm.deal.get',
  input: zDealRef,
  access: ALL,
  // Opted in for member-scoped Vy daily briefings (ADR-0049 amendment, #5073) and render-time morning briefings (#5080).
  memberVy: { reads: [] },
  memberBriefing: { reads: [] },
  handler: async (ctx, input): Promise<Deal> => loadView(ctx, input.dealId),
});

export const dealList = defineQuery({
  name: 'crm.deal.list',
  input: zDealListQuery,
  access: ALL,
  // Opted in for member-scoped Vy daily briefings (ADR-0049 amendment, #5073) and render-time morning briefings (#5080).
  memberVy: { reads: [] },
  memberBriefing: { reads: [] },
  handler: async (ctx, input): Promise<DealPage> => {
    const limit = input.limit ?? DEAL_PAGE_SIZE;
    let q = base(ctx);
    if (input.pipelineId) q = q.where('s.pipeline_id', '=', input.pipelineId);
    if (input.stageId) q = q.where('d.stage_id', '=', input.stageId);
    if (input.partyId) q = q.where('d.party_id', '=', input.partyId);
    if (input.ownerUserId) q = q.where('d.owner_user_id', '=', input.ownerUserId);
    if (input.status) q = q.where('s.kind', '=', input.status);
    // A saved view's filter and sort, or a page after a deal: the view's own order, the id as tie-breaker.
    if (input.filters !== undefined || (input.sort ?? null) !== null || input.after !== undefined) {
      const sort = input.sort ?? DEAL_DEFAULT_SORT;
      // A query has no command clock: one read takes the process clock once, for "created within the last N days".
      const now = new Date();
      const me = ctx.actor.type === 'user' ? ctx.actor.userId : null;
      q = q.where(
        filterCondition(
          'crm.deal',
          (input.filters as FilterAst | undefined) ?? { v: 1, all: [] },
          dealFields(),
          { me, today: vietnamToday(now), now },
          crmCustomFieldFilterResolver('deal', sql`d.id`, sql`d.org_id`),
        ),
      );
      // The sort is checked against the registry before anything is built from it.
      const order = sortTerms('crm.deal', input.sort ?? null, dealSortColumns(), sql`d.id`, DEAL_DEFAULT_SORT);
      if (input.after) q = q.where(dealsAfter(sort, input.after));
      for (const term of order) q = q.orderBy(term);
      const rows = await q.select(sql<string | null>`${dealSortText(sort)}`.as('sort_value')).limit(limit + 1).execute();
      const shown = rows.slice(0, limit);
      const items = shown.map((r) => view(r, mayDelete(ctx, r.created_by)));
      const last = shown.at(-1);
      const lastItem = items.at(-1);
      return { items, next: rows.length > limit && last && lastItem ? { createdAt: lastItem.createdAt, id: lastItem.id, value: last.sort_value } : null };
    }
    if (input.cursor) {
      const { createdAt, id } = input.cursor;
      q = q.where(sql<boolean>`(d.created_at, d.id) < (${new Date(createdAt)}::timestamptz, ${id}::uuid)`);
    }
    const rows = await q.orderBy('d.created_at', 'desc').orderBy('d.id', 'desc').limit(limit + 1).execute();
    const items = rows.slice(0, limit).map((r) => view(r, mayDelete(ctx, r.created_by)));
    const last = items.at(-1);
    return { items, next: rows.length > limit && last ? { createdAt: last.createdAt, id: last.id } : null };
  },
});

export const dealTitles = defineQuery({
  name: 'crm.deal.titles',
  input: z.strictObject({ dealIds: z.array(zId).max(50) }),
  access: ALL,
  handler: async (ctx, input): Promise<Array<{ id: string; title: string; partyName: string }>> => {
    userOf(ctx.actor);
    if (input.dealIds.length === 0) return [];
    const { rows } = await sql<{ id: string; title: string; party_name: string }>`
      SELECT d.id, d.title, p.name AS party_name
      FROM ludy_crm.deal d
      JOIN ludy_kernel.party p ON p.org_id = d.org_id AND p.id = d.party_id
      WHERE d.org_id = ${ctx.orgId}::uuid
        AND d.id = ANY(${sql.val(input.dealIds)}::uuid[])`.execute(ctx.trx);
    return rows.map((r) => ({ id: r.id, title: r.title, partyName: r.party_name }));
  },
});

const PARTY_OPEN_DEALS_MAX_PARTIES = 60;
const PARTY_OPEN_DEALS_MAX_PER_PARTY = 10;

export const partyOpenDeals = defineQuery({
  name: 'crm.party.open_deals',
  input: z.strictObject({
    // Matches mail.cross_app.crm_matches (20 people + 10 companies + 30 duplicates).
    partyIds: z.array(zId).max(PARTY_OPEN_DEALS_MAX_PARTIES),
    perPartyLimit: z.number().int().min(1).max(PARTY_OPEN_DEALS_MAX_PER_PARTY).optional(),
  }),
  access: ALL,
  handler: async (
    ctx,
    input,
  ): Promise<
    Array<{
      id: string;
      partyId: string;
      title: string;
      stageId: string;
      stageName: string;
      stageKind: 'open';
      pipelineName: string;
    }>
  > => {
    userOf(ctx.actor);
    const partyIds = [...new Set(input.partyIds)];
    if (partyIds.length === 0) return [];
    const perPartyLimit = input.perPartyLimit ?? PARTY_OPEN_DEALS_MAX_PER_PARTY;
    const { rows } = await sql<{
      id: string;
      party_id: string;
      title: string;
      stage_id: string;
      stage_name: string;
      pipeline_name: string;
    }>`
      WITH ranked AS (
        SELECT
          d.id,
          d.party_id,
          d.title,
          d.stage_id,
          s.name AS stage_name,
          pl.name AS pipeline_name,
          pg_catalog.row_number() OVER (
            PARTITION BY d.party_id
            ORDER BY d.created_at DESC, d.id DESC
          ) AS rn
        FROM ludy_crm.deal d
        JOIN ludy_kernel.party p ON p.org_id = d.org_id AND p.id = d.party_id
        JOIN ludy_crm.pipeline_stage s ON s.org_id = d.org_id AND s.id = d.stage_id
        JOIN ludy_crm.pipeline pl ON pl.org_id = s.org_id AND pl.id = s.pipeline_id
        WHERE d.org_id = ${ctx.orgId}::uuid
          AND d.party_id = ANY(${sql.val(partyIds)}::uuid[])
          AND p.erased_at IS NULL
          AND s.kind = 'open'
      )
      SELECT id, party_id, title, stage_id, stage_name, pipeline_name
      FROM ranked
      WHERE rn <= ${perPartyLimit}::int
      ORDER BY party_id, rn
    `.execute(ctx.trx);
    return rows.map((r) => ({
      id: r.id,
      partyId: r.party_id,
      title: r.title,
      stageId: r.stage_id,
      stageName: r.stage_name,
      stageKind: 'open' as const,
      pipelineName: r.pipeline_name,
    }));
  },
});

export const partyDeals = defineQuery({
  name: 'crm.party.deals',
  input: zPartyDealsQuery,
  access: ALL,
  handler: async (ctx, input): Promise<Deal[]> => {
    const rows = await base(ctx).where('d.party_id', '=', input.partyId).orderBy('d.created_at', 'desc').orderBy('d.id', 'desc').limit(200).execute();
    return rows.map((r) => view(r, mayDelete(ctx, r.created_by)));
  },
});

// The conversations linked to a contact (#2333; for a company, its people's too, and duplicates merged into it), read
// through ludy_kernel.conversation under its own row-level security (a member limited to other channels or without
// kernel.conversation.direct.read sees no entry for a direct or email thread), with no message body.
async function conversationsForParty(ctx: Reader, partyId: string, since: Date | null): Promise<ConversationOther[]> {
  const party = await ctx.trx
    .selectFrom('ludy_kernel.party')
    .select(['id', 'duplicate_of'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', partyId)
    .executeTakeFirst();
  if (!party) throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ hoặc công ty này');
  const keepId = party.duplicate_of ?? party.id;
  let q = ctx.trx
    .selectFrom('ludy_kernel.conversation as c')
    .innerJoin('ludy_kernel.channel_connection as cc', (j) => j.onRef('cc.org_id', '=', 'c.org_id').onRef('cc.id', '=', 'c.channel_connection_id'))
    .select(['c.id', 'c.kind', 'c.status', 'c.channel_connection_id', 'cc.provider', 'cc.display_name', 'c.last_message_at'])
    .where('c.org_id', '=', ctx.orgId)
    .where('c.party_id', 'is not', null)
    .where(
      sql<boolean>`EXISTS (
        SELECT 1 FROM ludy_kernel.party p
        LEFT JOIN ludy_kernel.party kp ON kp.org_id = p.org_id AND kp.id = coalesce(p.duplicate_of, p.id)
        LEFT JOIN ludy_kernel.party co ON co.org_id = kp.org_id AND co.id = kp.company_id
        WHERE p.org_id = c.org_id AND p.id = c.party_id
          AND (kp.id = ${keepId}::uuid OR coalesce(co.duplicate_of, co.id) = ${keepId}::uuid)
      )`,
    );
  if (since !== null) {
    q = q.where(sql<boolean>`(c.opened_at >= ${since}::timestamptz OR c.last_message_at >= ${since}::timestamptz)`);
  }
  const rows = await q.orderBy(sql`c.last_message_at DESC NULLS LAST`).orderBy('c.id', 'desc').limit(CONVERSATION_LIST_MAX).execute();
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind as ConversationKind,
    status: r.status as ConversationStatus,
    channel: { connectionId: r.channel_connection_id, provider: r.provider, displayName: r.display_name },
    lastMessageAt: r.last_message_at === null ? null : iso(r.last_message_at),
  }));
}

export const partyConversations = defineQuery({
  name: 'crm.party.conversations',
  input: zPartyDealsQuery,
  access: ALL,
  handler: async (ctx, input): Promise<ConversationOther[]> => conversationsForParty(ctx, input.partyId, null),
});

export const dealConversations = defineQuery({
  name: 'crm.deal.conversations',
  input: zDealRef,
  access: ALL,
  handler: async (ctx, input): Promise<ConversationOther[]> => {
    const deal = await ctx.trx.selectFrom('ludy_crm.deal').select(['id', 'party_id', 'created_at']).where('org_id', '=', ctx.orgId).where('id', '=', input.dealId).executeTakeFirst();
    if (!deal) throw notFound();
    return conversationsForParty(ctx, deal.party_id, new Date(deal.created_at));
  },
});

// A few parties whose name or tax code contains the text, for the deal form's picker. The text is matched as typed,
// with LIKE's own characters escaped.
export const partySearch = defineQuery({
  name: 'crm.party.search',
  input: zPartySearchQuery,
  access: ALL,
  handler: async (ctx, input): Promise<PartyChoice[]> => {
    const like = `%${input.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    let q = ctx.trx.selectFrom('ludy_kernel.party').select(['id', 'name', 'kind', 'tax_code']).where('org_id', '=', ctx.orgId);
    if (input.q) q = q.where((eb) => eb.or([eb('name', 'ilike', like), eb('tax_code', 'ilike', like)]));
    const rows = await q.orderBy('name').orderBy('id').limit(input.limit ?? PARTY_SEARCH_LIMIT).execute();
    return rows.map((r) => ({ id: r.id, name: r.name, kind: r.kind as PartyChoice['kind'], taxCode: r.tax_code }));
  },
});

export const dealCreateFromLead = defineCommand({
  name: 'crm.deal.create_from_lead',
  input: zDealCreateFromLead,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.conversation', id: input.conversationId }),
  handler: async (ctx, input): Promise<{ dealId: string; created: boolean }> => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới chạy được việc này');
    await lockPipeline(ctx);
    const existing = await ctx.trx
      .selectFrom('ludy_crm.deal')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('source_conversation_id', '=', input.conversationId)
      .executeTakeFirst();
    if (existing) return { dealId: existing.id, created: false };

    const conv = await ctx.trx
      .selectFrom('ludy_kernel.conversation')
      .select([
        'id',
        'kind',
        'channel_connection_id',
        'sender_unverified',
        'referral_ad_id',
        'lead_form_id',
        'campaign_id',
        'attribution',
        'opened_at',
        'last_inbound_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.conversationId)
      .executeTakeFirst();
    if (!conv || conv.kind !== 'lead') throw new DomainError('CONVERSATION_NOT_FOUND', 404, 'Không tìm thấy khách hàng tiềm năng này');
    await assertParty(ctx, input.partyId);

    const leadChannel = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['connected_by', 'provider'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', conv.channel_connection_id)
      .executeTakeFirst();

    // Resolve target stage: explicit active open stage -> explicit active pipeline's first open stage -> default pipeline's first open stage.
    let targetStageId: string | null = null;
    if (input.stageId) {
      let stageQuery = ctx.trx
        .selectFrom('ludy_crm.pipeline_stage as s')
        .innerJoin('ludy_crm.pipeline as p', (j) => j.onRef('p.org_id', '=', 's.org_id').onRef('p.id', '=', 's.pipeline_id'))
        .select(['s.id'])
        .where('s.org_id', '=', ctx.orgId)
        .where('s.id', '=', input.stageId)
        .where('s.kind', '=', 'open')
        .where('p.archived_at', 'is', null);
      if (input.pipelineId) {
        stageQuery = stageQuery.where('s.pipeline_id', '=', input.pipelineId);
      }
      const explicitStage = await stageQuery.executeTakeFirst();
      if (explicitStage) targetStageId = explicitStage.id;
    }
    if (!targetStageId && input.pipelineId) {
      const activePipeline = await ctx.trx
        .selectFrom('ludy_crm.pipeline')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.pipelineId)
        .where('archived_at', 'is', null)
        .executeTakeFirst();
      if (activePipeline) {
        const pipelineStagesList = await ensureStages(ctx, activePipeline.id);
        targetStageId = pipelineStagesList.find((s) => s.kind === 'open')?.id ?? null;
      }
    }
    if (!targetStageId) {
      const defaultStages = await ensureStages(ctx);
      targetStageId = defaultStages.find((s) => s.kind === 'open')?.id ?? null;
    }
    if (!targetStageId) throw new DomainError('STAGE_NOT_FOUND', 404, 'Không tìm thấy giai đoạn đang mở');

    const tenant = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['created_by', 'base_currency'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    const createdBy = tenant?.created_by ?? leadChannel?.connected_by;
    if (!createdBy) throw new DomainError('ORG_CREATOR_MISSING', 409, 'Không xác định được người tạo cơ hội');
    const currency = tenant?.base_currency ?? DEFAULT_CRM_CURRENCY;

    const rawTitle = input.formName ? oneLine(input.formName).slice(0, 200) : '';
    const title = rawTitle !== '' ? rawTitle : LEAD_DEAL_DEFAULT_TITLE;
    const sortKey = await keyFor(ctx, targetStageId, null, null, null);
    const row = await ctx.trx
      .insertInto('ludy_crm.deal')
      .values({
        org_id: ctx.orgId,
        party_id: input.partyId,
        title,
        amount: '0',
        currency,
        stage_id: targetStageId,
        sort_key: sortKey,
        expected_close: null,
        owner_user_id: null,
        source_conversation_id: input.conversationId,
        created_by: createdBy,
        created_at: ctx.now,
        updated_by: createdBy,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await ctx.trx
      .insertInto('ludy_crm.deal_stage_history')
      .values({
        org_id: ctx.orgId,
        deal_id: row.id,
        from_stage_id: null,
        to_stage_id: targetStageId,
        changed_by: createdBy,
        changed_at: ctx.now,
      })
      .execute();
    const leadSourceKind = deriveSourceKindFromConversation({
      provider: leadChannel?.provider ?? null,
      referralAdId: conv.referral_ad_id,
      leadFormId: conv.lead_form_id,
      campaignId: conv.campaign_id,
    });
    const leadUtmRaw = parseStoredAttributionJson(conv.attribution);
    // Hold click IDs out of canonical attribution on unverified lead fallback paths (#13167).
    const leadUtm = conv.sender_unverified
      ? { ...leadUtmRaw, clickId: null, clickIdKind: null }
      : leadUtmRaw;
    // Lead ingest stores the true submission timestamp on `last_inbound_at` while `opened_at` is processing time.
    const leadTouchedAt = conv.last_inbound_at ?? conv.opened_at;
    let skipLandingFallback = false;
    if (leadSourceKind === 'landing_page') {
      const existingLandingTouch = await ctx.trx
        .selectFrom('ludy_crm.attribution_touch')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('party_id', '=', input.partyId)
        .where('deal_id', 'is', null)
        .where('touch_role', '=', 'last')
        .where('source_kind', '=', 'landing_page')
        .where('touched_at', '>=', leadTouchedAt)
        .executeTakeFirst();
      skipLandingFallback = Boolean(existingLandingTouch);
    }
    await snapshotDealAttribution(ctx, {
      dealId: row.id,
      partyId: input.partyId,
      fallback: skipLandingFallback
        ? null
        : {
            sourceKind: leadSourceKind,
            sourceRefId: conv.referral_ad_id ?? conv.lead_form_id ?? conv.campaign_id ?? null,
            utm: leadUtm,
            touchedAt: leadTouchedAt,
          },
    });
    ctx.audit({
      dealId: row.id,
      partyId: input.partyId,
      conversationId: input.conversationId,
      stageId: targetStageId,
      ...(input.sourceTag ? { sourceTag: input.sourceTag } : {}),
    });
    await ctx.activity('kernel.party', input.partyId, 'deal.created', 'Mở cơ hội mới');
    return { dealId: row.id, created: true };
  },
});

export const dealCommands = [pipelineSetup, dealCreate, dealCreateFromLead, dealUpdate, dealMove, flowMoveDeal, dealDelete];
export const dealQueries = [pipelineStages, dealGet, dealList, dealTitles, partyOpenDeals, partyDeals, partyConversations, dealConversations, partySearch];
