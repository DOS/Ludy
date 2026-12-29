// SPDX-License-Identifier: AGPL-3.0-only
// The campaign drafts of running ads (W1, issue #2295, plan docs/plan/ads-write.md sections 3 and 10, ADR-0043). A person builds one campaign with its ad
// set and its ad, local validation (campaign-plan.ts) says what is wrong or missing, and an owner or admin submits it for approval: a proposal of
// ads.campaign.launch that names the plan, its hash and the largest amount it can spend, approved in the Inbox by someone who is not an author of it
// (P10, the one-person path aside, with a fresh second factor, P11). The approval holds the plan's amount against the caps and queues its launch (W2): the launch job creates the campaign paused at the platform and the activation job switches it on from the plan's first day, with no second approval (the screens say so, #3639).
//
// Who may do what: owners, admins and members draft (a member limited to some legal entities sees those entities' accounts only, by the row policy of the
// table); an owner or an admin asks for approval; an agent never submits (access lists no agent) and the AI coworker's drafts are written by the system in
// W1b. The database holds the rest (ludy_ads.campaign_draft_guard): a request waiting for approval freezes its draft, and a draft becomes `approved` only
// inside the execution of the approved proposal that names it.
import { sql, type SelectQueryBuilder } from 'kysely';
import { z } from 'zod';
import type { Database, MemberRole } from '@ludy/db';
import {
  ADS_CAMPAIGN_LAUNCH_COMMAND,
  ADS_CAMPAIGN_LAUNCH_KIND,
  adProviderRequiresFacebookPage,
  zAdsCampaignDraftSave,
  zAdsCampaignLaunchPayload,
  type AdsCampaignDraftSave,
  zId,
  type AdsCampaignDraftView,
  type AdsCampaignPlanDraft,
  type AdsLaunchView,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { canonicalJson, completePlan, flightDays, maxSpendOf, planHash, validatePlan, type PlanContext } from './campaign-plan.ts';
import { todayIn } from './domain.ts';
import { manageStatesOf } from './manage-state.ts';
import { cancelQueuedLaunches, launchesOfDrafts, lockedLaunch, queueLaunch, refuseOverCaps } from './launch-ledger.ts';
import { loadAdStyleForOrg, recordAdStyleEditDelta } from './style-profile.ts';
import { currentSetting, lockedSetting, onlyApproved, refuseOpenRequest } from './write.ts';

// The event the approval writes for the launch job (and the sweep writes again for a launch that waited): the relay turns it into a job of the queue ads-launch.
export const ADS_LAUNCH_QUEUED = 'ads.launch.queued';

const DRAFTERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];

type Db = Pick<CommandContext, 'trx' | 'orgId'>;

const accountMissing = () => new DomainError('ADS_ACCOUNT_NOT_FOUND', 404, 'Không tìm thấy tài khoản quảng cáo này');
const draftMissing = () => new DomainError('ADS_DRAFT_NOT_FOUND', 404, 'Không tìm thấy bản nháp chiến dịch này');
const draftClosed = () => new DomainError('ADS_DRAFT_CLOSED', 409, 'Bản nháp này đã được duyệt hoặc đã bị bỏ, không sửa được nữa');
const draftSubmitted = () => new DomainError('ADS_DRAFT_SUBMITTED', 409, 'Bản nháp này đang chờ duyệt trong Hộp thư; hãy từ chối đề xuất nếu muốn sửa');

// The columns the builder reads, with the dates, the money and the lists as text the contract knows.
const draftSelect = (db: Db['trx']) =>
  db
    .selectFrom('ludy_ads.ad_campaign_draft as d')
    .innerJoin('ludy_ads.ad_account as a', (j) => j.onRef('a.org_id', '=', 'd.org_id').onRef('a.id', '=', 'd.ad_account_id'))
    .select([
      'd.id',
      'd.ad_account_id',
      'd.bundle_id',
      'd.name',
      'd.objective',
      'd.status',
      'd.revision',
      'd.targeting',
      'd.link_url',
      'd.page_connection_id',
      'd.source_post_id',
      'd.media_file_id',
      'd.variants',
      'd.origin',
      'd.ai_fields',
      'd.proposal_id',
      'd.created_at',
      'd.updated_at',
      'a.name as account_name',
      'a.provider',
      'a.legal_entity_id',
      sql<string | null>`d.daily_budget::text`.as('daily_budget'),
      sql<string | null>`d.start_on::text`.as('start_on'),
      sql<string | null>`d.end_on::text`.as('end_on'),
      sql<string | null>`d.max_spend::text`.as('max_spend'),
    ]);

export interface DraftRow {
  id: string;
  ad_account_id: string;
  bundle_id: string | null;
  name: string;
  objective: string;
  status: string;
  revision: number;
  targeting: unknown;
  link_url: string | null;
  page_connection_id: string | null;
  source_post_id: string | null;
  media_file_id: string | null;
  variants: unknown;
  origin: string;
  ai_fields: string[];
  proposal_id: string | null;
  created_at: Date;
  updated_at: Date;
  account_name: string;
  provider: string;
  legal_entity_id: string;
  daily_budget: string | null;
  start_on: string | null;
  end_on: string | null;
  max_spend: string | null;
}
// A query for the drafts of the org, optionally one draft or one account's, newest first; `lock` takes the row for the command that changes it.
export function rows(
  ctx: Db,
  where: { id?: string; adAccountId?: string; notDiscarded?: boolean; postIds?: readonly string[] },
  lock = false,
): SelectQueryBuilder<Database & { d: Database['ludy_ads.ad_campaign_draft']; a: Database['ludy_ads.ad_account'] }, 'd' | 'a', DraftRow> {
  let q = draftSelect(ctx.trx).where('d.org_id', '=', ctx.orgId);
  if (where.id) q = q.where('d.id', '=', where.id);
  if (where.postIds) q = q.where('d.source_post_id', 'in', [...where.postIds]);
  if (where.adAccountId) q = q.where('d.ad_account_id', '=', where.adAccountId);
  if (where.notDiscarded) q = q.where('d.status', '<>', 'discarded');
  q = q.orderBy('d.updated_at', 'desc').orderBy('d.id');
  return lock ? q.forUpdate('d') : q;
}

// The draft's plan fields as the contract names them.
export function planOf(row: DraftRow): AdsCampaignPlanDraft {
  return {
    name: row.name,
    objective: row.objective as AdsCampaignPlanDraft['objective'],
    dailyBudget: row.daily_budget,
    startOn: row.start_on,
    endOn: row.end_on,
    targeting: Object.keys(row.targeting as object).length === 0 ? null : (row.targeting as AdsCampaignPlanDraft['targeting']),
    linkUrl: row.link_url,
    pageConnectionId: row.page_connection_id,
    sourcePostId: row.source_post_id,
    mediaFileId: row.media_file_id,
    variants: row.variants as AdsCampaignPlanDraft['variants'],
  };
}

// What local validation needs about an account and the org that does not depend on a draft: the switches and the caps in force, read now, in the
// caller's transaction (a list of drafts reads them once per account).
export interface ContextBase {
  writeEnabled: boolean;
  launchesBlocked: boolean;
  caps: PlanContext['caps'];
}
export async function contextBase(ctx: Db, accountId: string): Promise<ContextBase> {
  const setting = await currentSetting(ctx);
  const capRows = await ctx.trx
    .selectFrom('ludy_ads.ad_spend_cap')
    .select(['id', 'scope', 'ad_account_id', 'period', 'amount', 'currency'])
    .where('org_id', '=', ctx.orgId)
    .where((w) => w.or([w('scope', '=', 'org'), w('ad_account_id', '=', accountId)]))
    .orderBy('id')
    .execute();
  // The latest row of each (scope, account, period) is the cap in force.
  const latest = new Map<string, PlanContext['caps'][number]>();
  for (const c of capRows) latest.set(`${c.scope}:${c.ad_account_id ?? ''}:${c.period}`, { scope: c.scope as 'org' | 'account', adAccountId: c.ad_account_id, period: c.period as 'daily' | 'monthly', amount: String(c.amount), currency: c.currency });
  return { writeEnabled: setting?.write_enabled ?? false, launchesBlocked: setting?.launches_blocked ?? false, caps: [...latest.values()] };
}

export async function planContext(ctx: Db, account: { id: string; provider?: string | null | undefined; currency: string | null; timeZone: string | null; writeEnabled: boolean }, pageConnectionId: string | null | undefined, now: Date, known?: ContextBase): Promise<PlanContext> {
  const base = known ?? (await contextBase(ctx, account.id));
  let pageOk: boolean | null = null;
  if (adProviderRequiresFacebookPage(account.provider) && pageConnectionId) {
    const page = await ctx.trx.selectFrom('ludy_kernel.channel_connection').select(['provider', 'status']).where('org_id', '=', ctx.orgId).where('id', '=', pageConnectionId).executeTakeFirst();
    pageOk = page !== undefined && page.provider === 'facebook_page' && page.status === 'active';
  }
  return {
    today: todayIn(account.timeZone ?? 'UTC', now),
    currency: account.currency,
    provider: account.provider,
    caps: base.caps,
    adAccountId: account.id,
    writeEnabled: base.writeEnabled,
    accountWriteEnabled: account.writeEnabled,
    launchesBlocked: base.launchesBlocked,
    pageOk,
  };
}

// The complete plan of a draft and the Page connection it names, as the launch job runs them (null when the draft is gone or no longer holds a complete plan).
export async function draftPlanOf(ctx: Db, draftId: string): Promise<{ plan: NonNullable<ReturnType<typeof completePlan>>; pageConnectionId: string | null } | null> {
  const [row] = await rows(ctx, { id: draftId }).execute();
  if (!row) return null;
  const plan = completePlan(planOf(row));
  return plan ? { plan, pageConnectionId: row.page_connection_id } : null;
}

export async function accountOf(ctx: Db, adAccountId: string, lock = false) {
  let q = ctx.trx.selectFrom('ludy_ads.ad_account').select(['id', 'name', 'provider', 'currency', 'time_zone', 'result_kind', 'write_enabled', 'legal_entity_id']).where('org_id', '=', ctx.orgId).where('id', '=', adAccountId);
  if (lock) q = q.forShare();
  const account = await q.executeTakeFirst();
  if (!account) throw accountMissing();
  return { id: account.id, name: account.name, provider: account.provider, currency: account.currency, timeZone: account.time_zone, resultKind: account.result_kind, writeEnabled: account.write_enabled, legalEntityId: account.legal_entity_id };
}

// The open request for approval of a draft, if one waits in the Inbox.
export async function pendingProposal(ctx: Db, draftId: string): Promise<string | null> {
  const row = await ctx.trx
    .selectFrom('ludy_kernel.proposal')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('command', '=', ADS_CAMPAIGN_LAUNCH_COMMAND)
    .where('status', '=', 'pending')
    .where(sql<boolean>`payload @> ${JSON.stringify({ draftId })}::jsonb`)
    .limit(1)
    .executeTakeFirst();
  return row?.id ?? null;
}

export type ViewCache = Map<string, { account: Awaited<ReturnType<typeof accountOf>>; base: ContextBase }>;
export async function viewOf(ctx: Db & Pick<CommandContext, 'role'>, row: DraftRow, now: Date, cache: ViewCache = new Map(), launch: AdsLaunchView | null = null): Promise<AdsCampaignDraftView> {
  let known = cache.get(row.ad_account_id);
  if (!known) {
    const account = await accountOf(ctx, row.ad_account_id);
    known = { account, base: await contextBase(ctx, account.id) };
    cache.set(row.ad_account_id, known);
  }
  const { account } = known;
  const plan = planOf(row);
  const checked = validatePlan(plan, await planContext(ctx, account, row.page_connection_id, now, known.base));
  // The caps are the owners' and admins' to read (ads.write.state): a member sees that a cap is exceeded, not its amount.
  const seeCaps = ctx.role === 'owner' || ctx.role === 'admin';
  const issues = seeCaps ? checked.issues : checked.issues.map((i) => ('cap' in i.params ? { ...i, params: Object.fromEntries(Object.entries(i.params).filter(([k]) => k !== 'cap')) } : i));
  return {
    id: row.id,
    adAccountId: row.ad_account_id,
    adAccountName: row.account_name,
    bundleId: row.bundle_id,
    currency: account.currency,
    status: row.status as AdsCampaignDraftView['status'],
    revision: row.revision,
    plan,
    origin: row.origin as AdsCampaignDraftView['origin'],
    aiFields: row.ai_fields,
    maxSpend: checked.maxSpend,
    days: checked.days,
    // A draft that is over (approved or discarded) is judged no more.
    issues: row.status === 'draft' ? issues : [],
    pendingProposalId: row.status === 'draft' ? await pendingProposal(ctx, row.id) : null,
    // The ledger row of an approved draft: its commitment against the caps and where it stands.
    launch,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

// The columns a plan writes. `undefined` leaves a column as it is, `null` clears it.
export function columnsOf(plan: AdsCampaignPlanDraft) {
  const days = flightDays(plan.startOn, plan.endOn);
  return {
    name: plan.name,
    objective: plan.objective,
    ...(plan.dailyBudget !== undefined ? { daily_budget: plan.dailyBudget } : {}),
    ...(plan.startOn !== undefined ? { start_on: plan.startOn } : {}),
    ...(plan.endOn !== undefined ? { end_on: plan.endOn } : {}),
    ...(plan.targeting !== undefined ? { targeting: JSON.stringify(plan.targeting ?? {}) } : {}),
    ...(plan.linkUrl !== undefined ? { link_url: plan.linkUrl } : {}),
    ...(plan.pageConnectionId !== undefined ? { page_connection_id: plan.pageConnectionId } : {}),
    ...(plan.sourcePostId !== undefined ? { source_post_id: plan.sourcePostId } : {}),
    ...(plan.mediaFileId !== undefined ? { media_file_id: plan.mediaFileId } : {}),
    ...(plan.variants !== undefined ? { variants: JSON.stringify(plan.variants) } : {}),
    days,
  };
}

// The plan fields the AI coworker drafted and a person has since changed are no longer "drafted": compared as the canonical text of what was
// stored and what is stored now. The ad texts are compared without their pictures: choosing a picture does not change who wrote the words (#13638).
function stillDrafted(aiFields: readonly string[], before: AdsCampaignPlanDraft, after: AdsCampaignPlanDraft): string[] {
  const adTexts = (plan: AdsCampaignPlanDraft) => (plan.variants ?? []).map(({ headline, primaryText, callToAction }) => ({ headline, primaryText, callToAction }));
  return aiFields.filter((field) => {
    const key = field as keyof AdsCampaignPlanDraft;
    if (key === 'variants') return canonicalJson(adTexts(before)) === canonicalJson(adTexts(after));
    return canonicalJson(before[key] ?? null) === canonicalJson(after[key] ?? null);
  });
}

async function refuseUnknownMediaFile(ctx: Db, mediaFileId: string): Promise<void> {
  const file = await ctx.trx
    .selectFrom('ludy_kernel.file')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', mediaFileId)
    .where('source', '=', 'social')
    .executeTakeFirst();
  if (!file) throw new DomainError('ADS_DRAFT_REFERENCE', 422, 'Tệp đã chọn không thuộc thư viện media của tổ chức này');
}

async function refuseUnknownCreativeAsset(ctx: Db, creativeAssetId: string, allowArchived = false): Promise<{ id: string; file_id: string }> {
  let query = ctx.trx
    .selectFrom('ludy_ads.ad_creative_asset')
    .select(['id', 'file_id'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', creativeAssetId);
  if (!allowArchived) {
    query = query.where('status', '<>', 'archived');
  }
  const asset = await query.executeTakeFirst();
  if (!asset) throw new DomainError('ADS_DRAFT_REFERENCE', 422, 'Tài sản sáng tạo đã chọn không tồn tại hoặc đã lưu trữ trong tổ chức này');
  return asset;
}

async function refuseUnknownVariantReferences(
  ctx: Db,
  variants: AdsCampaignPlanDraft['variants'],
  allowedArchivedAssets?: ReadonlySet<string>,
): Promise<void> {
  if (!variants || variants.length === 0) return;
  const seenMedia = new Set<string>();
  const assetFileById = new Map<string, string>();
  for (const variant of variants) {
    const variantMediaId = variant.mediaFileId?.toLowerCase() ?? null;
    if (variantMediaId && !seenMedia.has(variantMediaId)) {
      seenMedia.add(variantMediaId);
      await refuseUnknownMediaFile(ctx, variantMediaId);
    }
    if (variant.creativeAssetId) {
      const assetKey = variant.creativeAssetId.toLowerCase();
      let expectedFileId = assetFileById.get(assetKey);
      if (expectedFileId === undefined) {
        const asset = await refuseUnknownCreativeAsset(ctx, assetKey, allowedArchivedAssets?.has(assetKey) === true);
        expectedFileId = asset.file_id.toLowerCase();
        assetFileById.set(assetKey, expectedFileId);
      }
      if (variantMediaId !== expectedFileId) {
        throw new DomainError('ADS_DRAFT_REFERENCE', 422, 'Tệp media của biến thể không khớp với tài sản sáng tạo đã chọn');
      }
    }
  }
}

// The Page and the media-library file (`source = 'social'`) a plan names are of this org: a foreign key would refuse an unknown one with an error nobody can read,
// and requiring `source = 'social'` refuses non-media-library files (such as confidential sign attachments or invoice uploads) at draft-save time as well as launch time.
// (The Social post a plan came from is another module's table: its id is kept as it is, and the screen that offers it offers the org's own posts.)
async function refuseUnknownReferences(
  ctx: Db,
  plan: AdsCampaignPlanDraft,
  allowedArchivedAssets?: ReadonlySet<string>,
): Promise<void> {
  if (plan.pageConnectionId) {
    const page = await ctx.trx.selectFrom('ludy_kernel.channel_connection').select('id').where('org_id', '=', ctx.orgId).where('id', '=', plan.pageConnectionId).executeTakeFirst();
    if (!page) throw new DomainError('ADS_DRAFT_REFERENCE', 422, 'Kênh hoặc trang đã chọn không thuộc tổ chức này');
  }
  if (plan.mediaFileId) {
    await refuseUnknownMediaFile(ctx, plan.mediaFileId);
  }
  await refuseUnknownVariantReferences(ctx, plan.variants, allowedArchivedAssets);
}

// Saves a draft: a new one for an account, or an edit of one that is still a draft with no request waiting. The plan may be incomplete; what is
// missing comes back as issues. The database stamps the revision and who changed it, and the largest amount is worked out here, in decimal. The save is one
// function so that the boost of a post (W3, boost.ts) writes the very same draft the builder does, through the same checks: there is no second way to make one.
// `boost` names the boost the draft is for (ids and numbers only, never text), which the audit row then carries.
export interface BoostFacts {
  postId: string;
  goal: string;
  audience: string;
  days: number;
  budget: string;
}
// `origin` 'ai' is the draft an AI app made over MCP (ads.mcp.campaign_draft_save): a new draft only, marked as the AI's with the plan fields it set (a person's edit then takes a field out of that list, as
// the database's draft guard allows, and never puts one in).
export async function saveCampaignDraft(
  ctx: CommandContext,
  input: AdsCampaignDraftSave,
  boost: BoostFacts | null = null,
  origin: 'human' | 'ai' = 'human',
  options?: { skipAudit?: boolean },
): Promise<AdsCampaignDraftView> {
  if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới lưu được bản nháp chiến dịch');
  const userId = ctx.actor.userId;
  const adAccountId = input.adAccountId.toLowerCase();
  const account = await accountOf(ctx, adAccountId);
  const { days, ...columns } = columnsOf(input.plan);
  let draftId = input.draftId?.toLowerCase();
  let learnedStyleHints: string[] = [];
  if (origin === 'ai' && draftId) throw new DomainError('ADS_DRAFT_AI_NEW_ONLY', 422, 'Ứng dụng AI chỉ tạo bản nháp mới, không sửa bản nháp có sẵn');
  if (draftId) {
    const [current] = await rows(ctx, { id: draftId }, true).execute();
    if (!current) throw draftMissing();
    if (current.ad_account_id !== adAccountId) throw new DomainError('ADS_DRAFT_ACCOUNT', 422, 'Bản nháp thuộc tài khoản quảng cáo khác');
    if (current.status !== 'draft') throw draftClosed();
    if (await pendingProposal(ctx, current.id)) throw draftSubmitted();
    // An editor that sends the revision it read does not overwrite what someone saved meanwhile.
    if (input.expectedRevision !== undefined && input.expectedRevision !== current.revision) {
      throw new DomainError('ADS_DRAFT_STALE', 409, 'Bản nháp đã được người khác sửa từ lúc bạn mở nó; hãy tải lại rồi sửa tiếp');
    }
    const beforePlan = planOf(current);
    const existingAssets = new Set(
      (beforePlan.variants ?? [])
        .map((v) => v.creativeAssetId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
        .map((id) => id.toLowerCase()),
    );
    await refuseUnknownReferences(ctx, input.plan, existingAssets);
    const merged: AdsCampaignPlanDraft = { ...beforePlan, ...Object.fromEntries(Object.entries(input.plan).filter(([, v]) => v !== undefined)) } as AdsCampaignPlanDraft;
    // A partial edit that omits mediaFileId must not silently preserve a legacy non-'social' file; passing mediaFileId: null clears it.
    if (input.plan.mediaFileId === undefined && merged.mediaFileId) {
      await refuseUnknownMediaFile(ctx, merged.mediaFileId);
    }
    if (input.plan.variants === undefined && merged.variants) {
      await refuseUnknownVariantReferences(ctx, merged.variants, existingAssets);
    }
    const maxSpend = merged.dailyBudget && flightDays(merged.startOn, merged.endOn) ? maxSpendOf(merged.dailyBudget, flightDays(merged.startOn, merged.endOn) as number) : null;
    await ctx.trx
      .updateTable('ludy_ads.ad_campaign_draft')
      .set({ ...columns, max_spend: maxSpend, ai_fields: stillDrafted(current.ai_fields, beforePlan, merged) })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', current.id)
      .execute();
    // Deterministically learn bounded closed-vocabulary ad-drafting preferences when a human edits an Uy draft (#2474).
    if (origin === 'human' && current.origin === 'ai' && ctx.actor.mcp === undefined) {
      learnedStyleHints = await recordAdStyleEditDelta(ctx, userId, beforePlan, merged);
    }
  } else {
    await refuseUnknownReferences(ctx, input.plan);
    const merged = input.plan;
    const maxSpend = merged.dailyBudget && days ? maxSpendOf(merged.dailyBudget, days) : null;
    const bundleId = input.bundleId ? input.bundleId.toLowerCase() : null;
    const aiFieldsForInsert =
      origin === 'ai'
        ? Object.entries(input.plan)
            .filter(([, v]) => v !== undefined)
            .map(([k]) => k)
        : input.aiGeneratedFields && input.aiGeneratedFields.length > 0
          ? [...new Set(input.aiGeneratedFields)].filter((k) => input.plan[k] !== undefined)
          : [];
    const effectiveOrigin: 'human' | 'ai' = origin === 'ai' || aiFieldsForInsert.length > 0 ? 'ai' : 'human';
    const inserted = await ctx.trx
      .insertInto('ludy_ads.ad_campaign_draft')
      .values({
        org_id: ctx.orgId,
        ad_account_id: adAccountId,
        legal_entity_id: account.legalEntityId,
        bundle_id: bundleId,
        ...columns,
        max_spend: maxSpend,
        created_by: userId,
        ...(effectiveOrigin === 'ai' ? { origin: 'ai' as const, ai_fields: aiFieldsForInsert } : {}),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    draftId = inserted.id;
  }
  const [saved] = await rows(ctx, { id: draftId }).execute();
  if (!saved) throw draftMissing();
  // The audit row has the ids, the amounts and the state, never the creative text (plan section 3.5).
  if (!options?.skipAudit) {
    ctx.audit({
      draftId,
      adAccountId,
      objective: saved.objective,
      revision: saved.revision,
      maxSpend: saved.max_spend,
      edited: input.draftId !== undefined,
      ...(learnedStyleHints.length > 0 ? { learnedStyleHints } : {}),
      ...(boost === null ? {} : { boost: true, postId: boost.postId, goal: boost.goal, audience: boost.audience, days: boost.days, budget: boost.budget }),
    });
  }
  return viewOf(ctx, saved, ctx.now);
}

export const adsCampaignDraftSave = defineCommand({
  name: 'ads.campaign.draft_save',
  input: zAdsCampaignDraftSave,
  risk: 'R1',
  sideEffect: 'internal',
  access: DRAFTERS,
  target: (input) => ({ type: 'ads.ad_account', id: input.adAccountId }),
  handler: (ctx, input): Promise<AdsCampaignDraftView> => saveCampaignDraft(ctx, input),
});

export const adsCampaignDraftDiscard = defineCommand({
  name: 'ads.campaign.draft_discard',
  input: z.strictObject({ draftId: zId }),
  risk: 'R1',
  sideEffect: 'internal',
  access: DRAFTERS,
  handler: async (ctx, input): Promise<{ draftId: string }> => {
    const [current] = await rows(ctx, { id: input.draftId.toLowerCase() }, true).execute();
    if (!current) throw draftMissing();
    if (current.status !== 'draft') throw draftClosed();
    if (await pendingProposal(ctx, current.id)) throw draftSubmitted();
    await ctx.trx.updateTable('ludy_ads.ad_campaign_draft').set({ status: 'discarded' }).where('org_id', '=', ctx.orgId).where('id', '=', current.id).execute();
    ctx.audit({ draftId: current.id, adAccountId: current.ad_account_id, discarded: true });
    return { draftId: current.id };
  },
});

// ---------------------------------------------------------------------------------------------------------------
// Asking for approval and the command an approval runs
// ---------------------------------------------------------------------------------------------------------------

// The request for approval of one draft, built from the database as it is now (shared by the person's request and by the system's, for an automatic Boost's waiting draft, #6539).
export async function prepareLaunchOf(ctx: CommandContext, id: string) {
  const draftId = id.toLowerCase();
  // The org's lock first (refuseOpenRequest takes it), so the caps and the switches read next are the ones this request commits to.
  await refuseOpenRequest(ctx, ADS_CAMPAIGN_LAUNCH_COMMAND, { draftId });
  const [row] = await rows(ctx, { id: draftId }, true).execute();
  if (!row) throw draftMissing();
  if (row.status !== 'draft') throw draftClosed();
  // The account row is held while this reads it, so a switch-off of the account at the same moment is seen or waits (it changes the row under its lock).
  const account = await accountOf(ctx, row.ad_account_id, true);
  const draft = planOf(row);
  const base = await contextBase(ctx, account.id);
  const checked = validatePlan(draft, await planContext(ctx, account, row.page_connection_id, ctx.now, base));
  const plan = completePlan(draft);
  if (!plan) throw new DomainError('ADS_DRAFT_INCOMPLETE', 422, 'Bản nháp chưa đủ thông tin để gửi duyệt', { issues: checked.issues.filter((i) => i.severity === 'error') });
  const errors = checked.issues.filter((i) => i.severity === 'error');
  if (errors.length > 0 || checked.maxSpend === null || checked.days === null || account.currency === null) {
    throw new DomainError('ADS_DRAFT_INVALID', 422, `Bản nháp chưa hợp lệ: ${errors.map((e) => e.code).join(', ')}`, { issues: errors });
  }
  // An early warning (W2-2): the plan with every launch that still commits against the caps, under the org's lock this request holds. The approval runs the
  // same check again, and that one is the authoritative one.
  await refuseOverCaps(ctx, { adAccountId: account.id, currency: account.currency, dailyBudget: plan.dailyBudget, startOn: plan.startOn, endOn: plan.endOn }, base.caps);
  return {
    kind: ADS_CAMPAIGN_LAUNCH_KIND,
    command: ADS_CAMPAIGN_LAUNCH_COMMAND,
    title: `Chạy chiến dịch ${plan.name}: tối đa ${checked.maxSpend} ${account.currency}`.slice(0, 300),
    // Parsed here as well as at the approval: a request the card or the approval could not read would sit in the Inbox stuck.
    payload: zAdsCampaignLaunchPayload.parse({
      draftId: row.id,
      revision: row.revision,
      adAccountId: account.id,
      adAccountName: account.name.slice(0, 200),
      amount: checked.maxSpend,
      currency: account.currency,
      days: checked.days,
      planHash: planHash(plan, account.id, account.currency),
      origin: row.origin as 'human' | 'ai',
      aiFields: row.ai_fields,
      plan,
    }),
    // The proposal belongs to the account's legal entity (#1538).
    legalEntityId: account.legalEntityId,
  };
}

// What a request for approval of a draft is made of: the plan as it is now, checked, with its hash and the largest amount it can spend. It writes
// nothing (a preparer): kernel.proposal.request stores the proposal. One request of a draft at a time.
export const adsCampaignPrepareLaunch = defineCommand({
  name: 'ads.campaign.prepare_launch',
  input: z.strictObject({ draftId: zId }),
  risk: 'R1',
  sideEffect: 'internal',
  // An owner or an admin asks (an agent never submits: it is listed nowhere here); an owner or an admin approves, never the one who asked unless
  // they are the only person who can (P10, the one-person path).
  access: MANAGERS,
  handler: async (ctx, input) => prepareLaunchOf(ctx, input.draftId),
});

// System-only helper invoked by Ludy Flows proposal preparer to build a valid launch proposal
// for an existing human-authored ad campaign draft under the exact same cap and validation rules.
export const adsCampaignFlowPrepareLaunch = defineCommand({
  name: 'ads.campaign.flow_prepare_launch',
  input: z.strictObject({ draftId: zId }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input) => prepareLaunchOf(ctx, input.draftId),
});

// What an approval runs (access 'proposal': only through kernel.proposal.approve, as the approver, in the approving transaction). It marks the plan
// approved, holds its amount against the caps and queues the launch (W2-2, W2-3, W2-4b). It re-checks everything the request was made under, because the proposal may be old.
export const adsCampaignLaunch = defineCommand({
  // A literal, not the contract's constant (which equals it): the job-egress invariant reads the name of every command whose events feed a queue with egress from
  // the source, and this command's event (ads.launch.queued) now feeds the launch queue.
  name: 'ads.campaign.launch',
  input: z.object({ payload: zAdsCampaignLaunchPayload, acceptFailedChecks: z.boolean().default(false) }),
  risk: 'R3',
  sideEffect: 'financial',
  access: 'proposal',
  proposalKind: ADS_CAMPAIGN_LAUNCH_KIND,
  mcp: { scope: 'ludy.ads.draft', mode: 'prepared_proposal' },
  target: (input) => ({ type: 'ads.ad_account', id: input.payload.adAccountId }),
  handler: async (ctx, { payload }): Promise<{ draftId: string; launchId: string; approved: true; maxSpend: string; currency: string }> => {
    if (!ctx.proposalId) throw onlyApproved();
    if (ctx.actor.type !== 'user') throw onlyApproved();
    // The org's lock, as the caps and the switches are changed under it: what is checked below is what stands when the draft is approved.
    await lockedSetting(ctx);
    const [row] = await rows(ctx, { id: payload.draftId.toLowerCase() }, true).execute();
    if (!row) throw draftMissing();
    if (row.status !== 'draft') throw draftClosed();
    const account = await accountOf(ctx, row.ad_account_id, true);
    const draft = planOf(row);
    const plan = completePlan(draft);
    // The proposal belongs to the legal entity the account was in when it was asked for (#1538); an account moved to another entity since is another
    // approval's business: a new request.
    const proposal = await ctx.trx.selectFrom('ludy_kernel.proposal').select('legal_entity_id').where('org_id', '=', ctx.orgId).where('id', '=', ctx.proposalId).executeTakeFirst();
    // The plan that was asked for is the plan that stands: a change after the request is a new request. What the card showed (the plan, the account,
    // the days) is the plan the hash binds, not only the hash.
    if (
      !plan ||
      account.currency === null ||
      row.revision !== payload.revision ||
      planHash(plan, account.id, account.currency) !== payload.planHash ||
      canonicalJson(plan) !== canonicalJson(payload.plan) ||
      payload.adAccountId.toLowerCase() !== account.id ||
      proposal?.legal_entity_id !== account.legalEntityId ||
      // The taint the card showed (who wrote the plan, which fields the AI coworker drafted) is the draft's now.
      payload.origin !== row.origin ||
      canonicalJson([...payload.aiFields].sort()) !== canonicalJson([...row.ai_fields].sort())
    ) {
      throw new DomainError('ADS_DRAFT_CHANGED', 409, 'Bản nháp đã thay đổi từ lúc đề xuất này được tạo; hãy tạo đề xuất mới');
    }
    const base = await contextBase(ctx, account.id);
    const checked = validatePlan(draft, await planContext(ctx, account, row.page_connection_id, ctx.now, base));
    const errors = checked.issues.filter((i) => i.severity === 'error');
    if (errors.length > 0 || checked.maxSpend === null || checked.maxSpend !== payload.amount || checked.days !== payload.days || account.currency !== payload.currency) {
      throw new DomainError('ADS_DRAFT_INVALID', 409, `Bản nháp không còn hợp lệ: ${errors.map((e) => e.code).join(', ') || 'amount'}`, { issues: errors });
    }
    // The authoritative cap check (W2-2), under the org's lock taken above and held to the end of this transaction, which also writes the commitment: the plan
    // with every launch that still commits (the plan alone was judged just above). Two launches approved together queue on the lock, and the second sees the
    // first's commitment.
    const window = { adAccountId: account.id, currency: account.currency, dailyBudget: plan.dailyBudget, startOn: plan.startOn, endOn: plan.endOn };
    await refuseOverCaps(ctx, window, base.caps);
    await ctx.trx.updateTable('ludy_ads.ad_campaign_draft').set({ status: 'approved' }).where('org_id', '=', ctx.orgId).where('id', '=', row.id).execute();
    // The ledger row: the plan's commitment, queued. The database accepts it only here, inside this approved execution (ludy_ads.launch_guard); nothing
    // launches it yet (W2-3's writer does, W2-4 makes the stop real).
    const launch = await queueLaunch(ctx, {
      draftId: row.id,
      adAccountId: account.id,
      legalEntityId: account.legalEntityId,
      proposalId: ctx.proposalId,
      planHash: payload.planHash,
      currency: account.currency,
      dailyBudget: plan.dailyBudget,
      startOn: plan.startOn,
      endOn: plan.endOn,
      amount: payload.amount,
      approverId: ctx.actor.userId,
    });
    // The launch job's trigger (W2-3): ids only. The relay turns it into a job of the queue ads-launch where this deployment has a writer; a lost event is queued
    // again by the sweep (ludy_ads.launch_requeue).
    await ctx.emit(ADS_LAUNCH_QUEUED, { launchId: launch.id, adAccountId: account.id });
    ctx.audit({ draftId: row.id, launchId: launch.id, adAccountId: account.id, maxSpend: payload.amount, currency: payload.currency, days: payload.days, planHash: payload.planHash, revision: row.revision });
    return { draftId: row.id, launchId: launch.id, approved: true, maxSpend: payload.amount, currency: payload.currency };
  },
});

// Cancels a launch that has not started: its commitment against the caps is released at once and the draft stays approved (a new plan is a new draft and a new
// approval). Only a queued launch: one the writer has started is stopped by the stop commands of W2-4. It reduces what may be spent, so it is an owner's or an
// admin's own (no proposal), and it takes the org's lock like the approvals, so a cancel and an approval queue.
export const adsLaunchCancel = defineCommand({
  name: 'ads.launch.cancel',
  input: z.strictObject({ launchId: zId }),
  risk: 'R2',
  sideEffect: 'external',
  access: MANAGERS,
  handler: async (ctx, input): Promise<{ launchId: string; released: string }> => {
    await lockedSetting(ctx);
    const launch = await lockedLaunch(ctx, input.launchId.toLowerCase());
    if (launch.state !== 'queued') throw new DomainError('ADS_LAUNCH_NOT_QUEUED', 409, 'Lần chạy này đã bắt đầu hoặc đã kết thúc nên không hủy được nữa');
    const cancelled = await cancelQueuedLaunches(ctx, 'cancelled', launch.ad_account_id, launch.id);
    if (cancelled !== 1) throw new DomainError('ADS_LAUNCH_NOT_QUEUED', 409, 'Lần chạy này đã bắt đầu hoặc đã kết thúc nên không hủy được nữa');
    ctx.audit({ launchId: launch.id, adAccountId: launch.ad_account_id, draftId: launch.draft_id, amount: launch.amount, currency: launch.currency, cancelled: true });
    return { launchId: launch.id, released: launch.amount };
  },
});

// ---------------------------------------------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------------------------------------------

export const adsCampaignDrafts = defineQuery({
  name: 'ads.campaign.drafts',
  input: z.strictObject({ adAccountId: zId.optional() }),
  access: DRAFTERS,
  handler: async (ctx: QueryContext, input): Promise<AdsCampaignDraftView[]> => {
    const list = await rows(ctx, { ...(input.adAccountId ? { adAccountId: input.adAccountId.toLowerCase() } : {}), notDiscarded: true }).limit(100).execute();
    const cache: ViewCache = new Map();
    const now = new Date();
    const launches = await launchesOfDrafts(ctx, list.filter((r) => r.status === 'approved').map((r) => r.id));
    await withManage(ctx, launches.values());
    const views: AdsCampaignDraftView[] = [];
    for (const row of list) views.push(await viewOf(ctx, row, now, cache, launches.get(row.id) ?? null));
    return views;
  },
});

export const adsCampaignDraft = defineQuery({
  name: 'ads.campaign.draft',
  input: z.strictObject({ draftId: zId }),
  access: DRAFTERS,
  handler: async (ctx: QueryContext, input): Promise<AdsCampaignDraftView> => {
    const [row] = await rows(ctx, { id: input.draftId.toLowerCase() }).execute();
    if (!row) throw draftMissing();
    const launches = row.status === 'approved' ? await launchesOfDrafts(ctx, [row.id]) : new Map<string, AdsLaunchView>();
    await withManage(ctx, launches.values());
    return viewOf(ctx, row, new Date(), new Map(), launches.get(row.id) ?? null);
  },
});

// The management state of the launches that are live (W4, #3835), added to their view: members read it, the screen shows the controls to owners and admins.
async function withManage(ctx: QueryContext, launches: Iterable<AdsLaunchView>): Promise<void> {
  const live = [...launches].filter((l) => l.state === 'live');
  const states = await manageStatesOf(
    ctx,
    live.map((l) => ({ id: l.id, ad_account_id: l.adAccountId, state: l.state, currency: l.currency, daily_budget: l.dailyBudget, end_text: l.endOn })),
  );
  for (const launch of live) {
    const state = states.get(launch.id);
    if (state) launch.manage = state;
  }
}

export interface AdsAutopilotDraftSource {
  adAccountId: string;
  adAccountName: string;
  provider: string;
  currency: string | null;
  timeZone: string | null;
  today: string;
  writeEnabled: boolean;
  accountWriteEnabled: boolean;
  launchesBlocked: boolean;
  caps: PlanContext['caps'];
  defaultPageConnectionId: string | null;
  orgName: string | null;
  adStyle: Awaited<ReturnType<typeof loadAdStyleForOrg>>;
  aiPaused: boolean;
  canSeeCaps: boolean;
}

export const adsCampaignAutopilotDraftSource = defineQuery({
  name: 'ads.campaign.autopilot_draft_source',
  input: z.strictObject({ adAccountId: zId }),
  access: DRAFTERS,
  handler: async (ctx: QueryContext, input): Promise<AdsAutopilotDraftSource> => {
    const account = await accountOf(ctx, input.adAccountId.toLowerCase());
    const [base, adStyle, orgRow, pageRow, gate] = await Promise.all([
      contextBase(ctx, account.id),
      loadAdStyleForOrg(ctx.trx, ctx.orgId),
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select('name')
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
      adProviderRequiresFacebookPage(account.provider)
        ? ctx.trx
            .selectFrom('ludy_kernel.channel_connection')
            .select('id')
            .where('org_id', '=', ctx.orgId)
            .where('provider', '=', 'facebook_page')
            .where('status', '=', 'active')
            .orderBy('connected_at', 'asc')
            .limit(1)
            .executeTakeFirst()
        : Promise.resolve(undefined),
      sql<{ blocked: boolean }>`
        SELECT (
          ludy_kernel.global_kill_switch_on('ai')
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.kill_switch k
            WHERE k.org_id = ${ctx.orgId}::uuid
              AND k.released_at IS NULL
              AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'ads'))
          )
        ) AS blocked
      `.execute(ctx.trx),
    ]);
    return {
      adAccountId: account.id,
      adAccountName: account.name,
      provider: account.provider,
      currency: account.currency,
      timeZone: account.timeZone,
      today: todayIn(account.timeZone ?? 'UTC', new Date()),
      writeEnabled: base.writeEnabled,
      accountWriteEnabled: account.writeEnabled,
      launchesBlocked: base.launchesBlocked,
      caps: base.caps,
      defaultPageConnectionId: pageRow?.id ?? null,
      orgName: orgRow?.name ?? null,
      adStyle,
      aiPaused: gate.rows[0]?.blocked === true,
      canSeeCaps: ctx.role === 'owner' || ctx.role === 'admin',
    };
  },
});

export const campaignCommands = [adsCampaignDraftSave, adsCampaignDraftDiscard, adsCampaignPrepareLaunch, adsCampaignFlowPrepareLaunch, adsCampaignLaunch, adsLaunchCancel];
export const campaignQueries = [adsCampaignDrafts, adsCampaignDraft, adsCampaignAutopilotDraftSource];
