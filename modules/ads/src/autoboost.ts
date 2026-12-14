// SPDX-License-Identifier: AGPL-3.0-only
// Automated Boost inside a monthly spending cap (ads W6, issue #6511, plan docs/plan/ads-write.md W6 and Q8; owner decision 2026-12-04: "Làm, có trần chi tiêu").
//
// The money path has ONE new way in, and it is narrow. An owner asks for a rule (`ads.autoboost.prepare_enable`), which is an R3 proposal approved exactly like a cap
// (`ads.autoboost.enable`: an owner or an admin who is not its author, with a fresh second factor): approving it IS the person's approval of the spend the rule can make, up to
// the month's cap. The approval freezes the rule and a hash of it (ludy_ads.autoboost_rule_guard). After that the system's run of one post (`ads.autoboost.run_one`) may queue a
// launch WITHOUT a proposal of its own, and only when the database agrees (ludy_ads.launch_guard asks ludy_ads.autoboost_authorizes): the rule is on and unexpired, its approval is
// intact, no kill switch holds, the launch's amount and days are exactly the frozen per-boost values, the account and the Page are the approved ones, and what the rule's own launches
// already commit this month, recomputed in NUMERIC under the org's lock, plus this flight stays within the cap. Every other check of a launch (the account and org caps, the switches,
// the plan's own validation, one boost per post) is kept: the run calls the same functions the approval of `ads.campaign.launch` calls.
//
// Over the rule's cap the run spends nothing: it saves the draft and marks the post `needs_approval`, and the sweep then files a real Inbox item for it (ads.autoboost.waiting and
// ads.autoboost.prepare_approval, filed by kernel.proposal.request_system, #6539 part 2b): an ordinary ads.campaign.launch proposal that an owner or an admin approves. Switching the rule off (or the kill switch) stops the next run at the guard and cancels the launches of the rule that have not started.
//
// The AI coworker (Uy) only ranks and words a boost, through the AI budget meter, in the caller of `run_one`; the rule works on the threshold alone with AI off. Ads reads no Social
// table: the post's words and link arrive in the command's input, copied by the caller, and only the post's id is kept.
import { Decimal } from 'decimal.js';
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  ADS_AUTOBOOST_ACTIONABLE_REFUSALS,
  ADS_AUTOBOOST_ENABLE_COMMAND,
  ADS_AUTOBOOST_ENABLE_KIND,
  zAdsAutoboostDisable,
  zAdsAutoboostEnablePayload,
  zAdsAutoboostRule,
  zAdsAutoboostRunOne,
  zAdsAutoboostStateInput,
  zId,
  type AdsAutoboostDueRule,
  type AdsAutoboostRuleView,
  type AdsAutoboostRun,
  type AdsAutoboostSkip,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { autoboostRuleHash, boostAmount, GOAL_OF_OBJECTIVE, ruleProblem } from './autoboost-rule.ts';
import { boostsOf, isGoing } from './boost.ts';
import { boostPlan, OBJECTIVE_OF_GOAL } from './boost-plan.ts';
import { ADS_LAUNCH_QUEUED, accountOf, columnsOf, contextBase, planContext, prepareLaunchOf } from './campaign-draft.ts';
import { completePlan, maxSpendOf, planHash, validatePlan } from './campaign-plan.ts';
import { addDays, todayIn } from './domain.ts';
import { queueLaunch, refuseOverCaps } from './launch-ledger.ts';
import { currentSetting, lockedSetting, onlyApproved, refuseOpenRequest } from './write.ts';

const OWNERS: readonly MemberRole[] = ['owner'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];

const requireSystem = (ctx: Pick<CommandContext, 'actor'>) => {
  if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới được thực hiện thao tác này');
};

// What stops a rule from being asked for or approved, each its own code the screen words (written out as DomainError calls so the screen's table of codes finds each).
async function refuseUnready(ctx: Pick<CommandContext, 'trx' | 'orgId'>, account: Awaited<ReturnType<typeof accountOf>>, rule: z.infer<typeof zAdsAutoboostRule>): Promise<void> {
  const setting = await currentSetting(ctx);
  if (!setting?.write_enabled) throw new DomainError('ADS_AUTOBOOST_OFF', 409, 'Việc chạy quảng cáo đang tắt cho tổ chức nên chưa bật được tự động đẩy bài');
  if (setting.launches_blocked) throw new DomainError('ADS_AUTOBOOST_BLOCKED', 409, 'Việc chạy quảng cáo đang bị chặn; chủ sở hữu cần mở lại trước');
  if (!account.writeEnabled) throw new DomainError('ADS_AUTOBOOST_ACCOUNT_OFF', 409, 'Tài khoản quảng cáo này chưa được bật để chạy quảng cáo');
  if (account.currency === null || account.timeZone === null) throw new DomainError('ADS_AUTOBOOST_ACCOUNT_NOT_READY', 409, 'Tài khoản quảng cáo này chưa đọc được đơn vị tiền hoặc múi giờ; hãy làm mới số liệu trước');
  if (account.currency !== rule.currency) throw new DomainError('ADS_AUTOBOOST_CURRENCY', 422, 'Đơn vị tiền của quy tắc không khớp với tài khoản quảng cáo', { currency: account.currency });
  const page = await ctx.trx.selectFrom('ludy_kernel.channel_connection').select(['provider', 'status']).where('org_id', '=', ctx.orgId).where('id', '=', rule.pageConnectionId.toLowerCase()).executeTakeFirst();
  if (!page || page.provider !== 'facebook_page' || page.status !== 'active') throw new DomainError('ADS_AUTOBOOST_PAGE_NEEDED', 422, 'Quảng cáo cần chạy dưới tên một Trang Facebook đã kết nối; hãy chọn một Trang đang hoạt động của tổ chức');
  const problem = ruleProblem(rule);
  if (problem === 'daily_decimals') throw new DomainError('ADS_AUTOBOOST_DAILY_DECIMALS', 422, 'Ngân sách mỗi ngày có phần lẻ nhỏ hơn đơn vị tiền nhỏ nhất của tài khoản', { problem });
  if (problem === 'cap_below_boost') throw new DomainError('ADS_AUTOBOOST_CAP_BELOW_BOOST', 422, 'Hạn mức tháng nhỏ hơn số tiền của một lượt đẩy bài (ngân sách mỗi ngày nhân số ngày)', { problem });
}

// Asks for a rule to be turned on or changed. The request is an R3 proposal: nothing is stored until an approver signs it, and the approval freezes these values and their hash.
export const adsAutoboostPrepareEnable = defineCommand({
  name: 'ads.autoboost.prepare_enable',
  input: zAdsAutoboostRule,
  risk: 'R1',
  sideEffect: 'internal',
  // The owner asks (a spend cap is the owner's, ADR-0043 point 3); an owner or an admin who is not the author approves, with a fresh second factor, like a cap.
  access: OWNERS,
  target: (input) => ({ type: 'ads.ad_account', id: input.adAccountId }),
  handler: async (ctx, input) => {
    const rule = { ...input, adAccountId: input.adAccountId.toLowerCase(), pageConnectionId: input.pageConnectionId.toLowerCase() };
    // The org's lock first (refuseOpenRequest takes it), so what is read next is what this request commits to.
    await refuseOpenRequest(ctx, ADS_AUTOBOOST_ENABLE_COMMAND, { adAccountId: rule.adAccountId });
    const account = await accountOf(ctx, rule.adAccountId, true);
    await refuseUnready(ctx, account, rule);
    const ruleHash = autoboostRuleHash(rule);
    const existing = await ctx.trx
      .selectFrom('ludy_ads.ad_autoboost_rule')
      .select(['enabled', 'rule_hash', sql<boolean>`expires_at > pg_catalog.now()`.as('live')])
      .where('org_id', '=', ctx.orgId)
      .where('ad_account_id', '=', rule.adAccountId)
      .executeTakeFirst();
    if (existing?.enabled && existing.live && existing.rule_hash === ruleHash) throw new DomainError('ADS_AUTOBOOST_UNCHANGED', 409, 'Quy tắc này đang bật đúng như vậy rồi');
    const currency = account.currency as string;
    return {
      kind: ADS_AUTOBOOST_ENABLE_KIND,
      command: ADS_AUTOBOOST_ENABLE_COMMAND,
      title: `Bật tự động đẩy bài cho ${account.name.slice(0, 120)}: tối đa ${rule.monthlyCap} ${currency} mỗi tháng, mỗi lượt ${boostAmount(rule.dailyBudget, rule.days)} ${currency}`.slice(0, 300),
      // Parsed here as well as at the approval: a request the card or the approval could not read would sit in the Inbox stuck.
      payload: zAdsAutoboostEnablePayload.parse({
        adAccountId: rule.adAccountId,
        adAccountName: account.name.slice(0, 200),
        goal: rule.goal,
        audience: rule.audience,
        pageConnectionId: rule.pageConnectionId,
        currency,
        amount: rule.monthlyCap,
        dailyBudget: rule.dailyBudget,
        days: rule.days,
        threshold: rule.threshold,
        withinDays: rule.withinDays,
        ruleHash,
      }),
      // The proposal belongs to the account's legal entity (#1538).
      legalEntityId: account.legalEntityId,
    };
  },
});

// What an approval runs (access 'proposal': only through kernel.proposal.approve, as the approver, in the approving transaction). It stores the rule the approver saw, switched on;
// the database stamps the proposal, the approver and the expiry and refuses any other way in (ludy_ads.autoboost_rule_guard). It re-checks what the request was made under.
export const adsAutoboostEnable = defineCommand({
  name: ADS_AUTOBOOST_ENABLE_COMMAND,
  input: z.object({ payload: zAdsAutoboostEnablePayload, acceptFailedChecks: z.boolean().default(false) }),
  risk: 'R3',
  sideEffect: 'financial',
  access: 'proposal',
  proposalKind: ADS_AUTOBOOST_ENABLE_KIND,
  target: (input) => ({ type: 'ads.ad_account', id: input.payload.adAccountId }),
  handler: async (ctx, { payload }): Promise<{ ruleId: string; adAccountId: string; monthlyCap: string; currency: string }> => {
    if (!ctx.proposalId) throw onlyApproved();
    if (ctx.actor.type !== 'user') throw onlyApproved();
    // The org's lock, as the switches and the caps are changed under it.
    await lockedSetting(ctx);
    const adAccountId = payload.adAccountId.toLowerCase();
    const rule = {
      adAccountId,
      goal: payload.goal,
      audience: payload.audience,
      pageConnectionId: payload.pageConnectionId.toLowerCase(),
      currency: payload.currency,
      monthlyCap: payload.amount,
      dailyBudget: payload.dailyBudget,
      days: payload.days,
      threshold: payload.threshold,
      withinDays: payload.withinDays,
    };
    // What the card showed is what the hash binds: a payload whose values do not hash to its own hash is not one this request made.
    if (autoboostRuleHash(rule) !== payload.ruleHash) throw new DomainError('ADS_AUTOBOOST_CHANGED', 409, 'Đề xuất này không khớp với quy tắc đã hiển thị; hãy từ chối và tạo đề xuất mới');
    const account = await accountOf(ctx, adAccountId, true);
    const proposal = await ctx.trx.selectFrom('ludy_kernel.proposal').select('legal_entity_id').where('org_id', '=', ctx.orgId).where('id', '=', ctx.proposalId).executeTakeFirst();
    if (proposal?.legal_entity_id !== account.legalEntityId) throw new DomainError('ADS_AUTOBOOST_CHANGED', 409, 'Tài khoản đã đổi pháp nhân từ lúc đề xuất này được tạo; hãy tạo đề xuất mới');
    await refuseUnready(ctx, account, rule);
    const values = {
      currency: rule.currency,
      monthly_cap: rule.monthlyCap,
      daily_budget: rule.dailyBudget,
      days: rule.days,
      objective: OBJECTIVE_OF_GOAL[rule.goal],
      audience: rule.audience,
      page_connection_id: rule.pageConnectionId,
      threshold: rule.threshold,
      within_days: rule.withinDays,
    };
    const existing = await ctx.trx.selectFrom('ludy_ads.ad_autoboost_rule').select(['id', 'enabled']).where('org_id', '=', ctx.orgId).where('ad_account_id', '=', adAccountId).forUpdate().executeTakeFirst();
    let ruleId: string;
    let cancelled = 0;
    let released: { count: number; postIds: string[] } = { count: 0, postIds: [] };
    if (existing) {
      // A rule that is on is first switched off, so turning it on again always goes through the approval branch of the guard (renewing the expiry even when no value changed).
      if (existing.enabled) await ctx.trx.updateTable('ludy_ads.ad_autoboost_rule').set({ enabled: false }).where('org_id', '=', ctx.orgId).where('id', '=', existing.id).execute();
      await ctx.trx.updateTable('ludy_ads.ad_autoboost_rule').set({ ...values, enabled: true }).where('org_id', '=', ctx.orgId).where('id', '=', existing.id).execute();
      ruleId = existing.id;
      // A new approval is a new proposal id, and a launch queued under the old one would fail its activation: those that have not started are cancelled now (their commitments are released), and
      // the next run queues what the new rule allows.
      cancelled = (
        await ctx.trx.updateTable('ludy_ads.ad_launch').set({ state: 'cancelled', stop_reason: 'switch_off' }).where('org_id', '=', ctx.orgId).where('autoboost_rule_id', '=', existing.id).where('state', '=', 'queued').returning('id').execute()
      ).length;
      // The posts those launches (and an earlier switch-off's) were queued for keep a handled row, and a refused post keeps its refusal: both are released so the new rule is offered them
      // again (#8201). Without this the posts a re-approval strands are never boosted.
      released = await releasePosts(ctx, existing.id);
    } else {
      const inserted = await ctx.trx.insertInto('ludy_ads.ad_autoboost_rule').values({ org_id: ctx.orgId, ad_account_id: adAccountId, legal_entity_id: account.legalEntityId, ...values, enabled: true }).returning('id').executeTakeFirstOrThrow();
      ruleId = inserted.id;
    }
    ctx.audit({
      ruleId,
      adAccountId,
      monthlyCap: rule.monthlyCap,
      dailyBudget: rule.dailyBudget,
      days: rule.days,
      goal: rule.goal,
      threshold: rule.threshold,
      withinDays: rule.withinDays,
      ruleHash: payload.ruleHash,
      renewed: existing !== undefined,
      launchesCancelled: cancelled,
      postsReleased: released.count,
      releasedCount: released.count,
      releasedPostIds: released.postIds,
    });
    return { ruleId, adAccountId, monthlyCap: rule.monthlyCap, currency: rule.currency };
  },
});

// Switches a rule off. It only reduces what may be spent, so it is an owner's or an admin's own (no proposal), like lowering a cap: the next run stops at the database, and the launches
// of the rule that have not started are cancelled now so their commitments are released (a launch that has started is stopped with the stop commands of W4, as always).
export const adsAutoboostDisable = defineCommand({
  name: 'ads.autoboost.disable',
  runsWhenOff: 'turns an automatic rule off, so spend control can still be taken back while the app is off',
  input: zAdsAutoboostDisable,
  risk: 'R2',
  sideEffect: 'external',
  access: MANAGERS,
  target: (input) => ({ type: 'ads.ad_account', id: input.adAccountId }),
  handler: async (ctx, input): Promise<{ disabled: boolean; launchesCancelled: number }> => {
    // The org's lock, so a switch-off and a run queue: a run that starts after this sees the rule off.
    await lockedSetting(ctx);
    const adAccountId = input.adAccountId.toLowerCase();
    const rule = await ctx.trx.selectFrom('ludy_ads.ad_autoboost_rule').select(['id', 'enabled']).where('org_id', '=', ctx.orgId).where('ad_account_id', '=', adAccountId).forUpdate().executeTakeFirst();
    if (!rule) throw new DomainError('ADS_AUTOBOOST_NOT_FOUND', 404, 'Tài khoản này chưa có quy tắc tự động đẩy bài');
    if (rule.enabled) await ctx.trx.updateTable('ludy_ads.ad_autoboost_rule').set({ enabled: false }).where('org_id', '=', ctx.orgId).where('id', '=', rule.id).execute();
    const cancelled = await ctx.trx
      .updateTable('ludy_ads.ad_launch')
      .set({ state: 'cancelled', stop_reason: 'switch_off' })
      .where('org_id', '=', ctx.orgId)
      .where('autoboost_rule_id', '=', rule.id)
      .where('state', '=', 'queued')
      .returning('id')
      .execute();
    ctx.audit({ ruleId: rule.id, adAccountId, wasEnabled: rule.enabled, launchesCancelled: cancelled.length });
    return { disabled: true, launchesCancelled: cancelled.length };
  },
});

const skipped = (reason: AdsAutoboostSkip): AdsAutoboostRun => ({ outcome: 'skipped', reason });

// The rows of a rule that are inert after a new approval (a refused post, a launch a switch-off cancelled), deleted by the database's own function: tenant roles cannot delete from the table.
// Returns both the total count and up to 50 released post ids (newest first) for the audit trail (#8427).
async function releasePosts(ctx: Pick<CommandContext, 'trx'>, ruleId: string): Promise<{ count: number; postIds: string[] }> {
  const { rows } = await sql<{ released_count: number; released_post_ids: string[] | null }>`SELECT released_count, released_post_ids FROM ludy_ads.autoboost_release_posts_detail(${ruleId}::uuid)`.execute(ctx.trx);
  const row = rows[0];
  return { count: row?.released_count ?? 0, postIds: row?.released_post_ids ?? [] };
}

// What a refused plan is made of. A refusal about the POST itself (no link of its own, a missing field) is final for the rule's version: it is recorded as a handled row and the post is not
// offered again. Anything about the rule or the account (a cap too low, a switch off, an unknown currency or Page, a budget too small) is not the post's fault and may change without the
// rule changing, so it is not recorded: the run ends the rule's pass as a stop (the caps as `account_cap`, the rest as `account_not_ready`) and the next sweep asks again, one try for the
// rule instead of one per post.
const POST_REFUSALS: ReadonlySet<string> = new Set<string>(ADS_AUTOBOOST_ACTIONABLE_REFUSALS);
const CAP_REFUSALS: ReadonlySet<string> = new Set(['no_cap', 'cap_currency', 'daily_cap_exceeded', 'monthly_cap_exceeded']);
// The refusal that decides among several: one that is not the post's own wins, so a plan the account's caps refuse is never recorded against the post.
const firstRefusal = (codes: string[]): string | undefined => codes.find((c) => !POST_REFUSALS.has(c)) ?? codes[0];
const refusalOf = (code: string | undefined): string => (code !== undefined && /^[a-z_]{1,40}$/.test(code) ? code : 'plan_invalid');

// A post the plan rules refuse for its own sake is recorded once, as a handled row with its reason, so the sweep stops offering it every hour and its candidate slot goes to a post that can be
// boosted. The next approval of the rule releases it (the rule may allow it then). It is still reported as skipped, as before. A refusal that is not the post's own is not recorded (see above).
async function refusePost(
  ctx: CommandContext,
  rule: { id: string; ad_account_id: string },
  account: { id: string; legalEntityId: string; currency: string | null },
  postId: string,
  total: string,
  refusal: string,
): Promise<AdsAutoboostRun> {
  if (!POST_REFUSALS.has(refusal)) return skipped(CAP_REFUSALS.has(refusal) ? 'account_cap' : 'account_not_ready');
  await ctx.trx
    .insertInto('ludy_ads.ad_autoboost_post')
    .values({ org_id: ctx.orgId, rule_id: rule.id, ad_account_id: account.id, legal_entity_id: account.legalEntityId, post_id: postId, outcome: 'refused', refusal, amount: total })
    .execute();
  ctx.audit({ ruleId: rule.id, postId, outcome: 'refused', refusal, adAccountId: account.id });
  return skipped('plan_refused');
}

// The system's run of one post against one rule. The caller (the worker that sweeps the posts that qualify, which reads Social's own numbers and passes the post's words in)
// decides WHICH post; this command decides whether the money may move, in one transaction under the org's lock:
//   - the rule must be on, unexpired, its approval intact and no kill switch on (the database says so: ludy_ads.autoboost_standing_now);
//   - a post is handled once (ludy_ads.ad_autoboost_post is unique per post) and is skipped while another boost of it waits or runs (the W3 rule);
//   - the plan is the one boost's plan, with the rule's frozen daily budget, days, audience and Page, validated by the same local rules as any draft, and the account and org caps
//     of W2-2 are checked as an approval checks them;
//   - within the rule's monthly cap the launch is queued with no proposal (the database judges it again at the ledger row: ludy_ads.launch_guard), over it NOTHING is queued: the
//     draft is saved and the post is marked `needs_approval` for a person to submit.
export const adsAutoboostRunOne = defineCommand({
  name: 'ads.autoboost.run_one',
  input: zAdsAutoboostRunOne,
  risk: 'R3',
  sideEffect: 'financial',
  access: 'system',
  target: (input) => ({ type: 'ads.ad_autoboost_rule', id: input.ruleId }),
  handler: async (ctx, input): Promise<AdsAutoboostRun> => {
    requireSystem(ctx);
    const ruleId = input.ruleId.toLowerCase();
    const postId = input.postId.toLowerCase();
    // The org's lock, then everything below reads what stands: two runs at once (two posts racing for the last of the cap, or one post twice) queue here and the second sees the first.
    const setting = await lockedSetting(ctx);
    const rule = await ctx.trx
      .selectFrom('ludy_ads.ad_autoboost_rule')
      .select([
        'id',
        'ad_account_id',
        'enabled',
        'objective',
        'audience',
        'page_connection_id',
        'days',
        'approved_by',
        'proposal_id',
        sql<string>`daily_budget::text`.as('daily_budget'),
        sql<boolean>`ludy_ads.autoboost_standing_now(id)`.as('standing'),
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', ruleId)
      .forUpdate()
      .executeTakeFirst();
    if (!rule || !rule.enabled || !rule.standing || rule.approved_by === null || rule.proposal_id === null) return skipped('rule_off');
    if (!setting.write_enabled || setting.launches_blocked) return skipped('switches_off');
    const account = await accountOf(ctx, rule.ad_account_id, true);
    if (!account.writeEnabled || account.currency === null || account.timeZone === null) return skipped('account_not_ready');
    const page = await ctx.trx.selectFrom('ludy_kernel.channel_connection').select(['provider', 'status']).where('org_id', '=', ctx.orgId).where('id', '=', rule.page_connection_id).executeTakeFirst();
    if (!page || page.provider !== 'facebook_page' || page.status !== 'active') return skipped('account_not_ready');
    // Once per post for an active outcome (launched or waiting across any rule), and once per rule version for a refusal: a refusal under rule A never blocks rule B (#8427).
    const handled = await ctx.trx
      .selectFrom('ludy_ads.ad_autoboost_post')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('post_id', '=', postId)
      .where((eb) => eb.or([eb('rule_id', '=', ruleId), eb('outcome', '<>', 'refused')]))
      .executeTakeFirst();
    if (handled) return skipped('already_handled');
    if ((await boostsOf(ctx, [postId])).some(isGoing)) return skipped('post_boosted');
    // The plan of one boost: the rule's frozen values, never the caller's.
    const goal = GOAL_OF_OBJECTIVE[rule.objective as keyof typeof GOAL_OF_OBJECTIVE];
    const total = boostAmount(rule.daily_budget, rule.days);
    const made = boostPlan(
      { adAccountId: account.id, postId, goal, audience: rule.audience as 'vn_all', budget: total, days: rule.days, pageConnectionId: rule.page_connection_id, creative: input.creative, linkUrl: input.linkUrl },
      { today: todayIn(account.timeZone, ctx.now), currency: account.currency },
    );
    if ('refusal' in made) return refusePost(ctx, rule, account, postId, total, made.refusal);
    if (made.plan.dailyBudget !== new Decimal(rule.daily_budget).toFixed()) return refusePost(ctx, rule, account, postId, total, 'budget_changed');
    const base = await contextBase(ctx, account.id);
    const checked = validatePlan(made.plan, await planContext(ctx, account, rule.page_connection_id, ctx.now, base));
    const plan = completePlan(made.plan);
    if (!plan || checked.issues.some((i) => i.severity === 'error') || checked.maxSpend !== total || checked.days !== rule.days) {
      return refusePost(ctx, rule, account, postId, total, refusalOf(firstRefusal(checked.issues.filter((i) => i.severity === 'error').map((i) => i.code))));
    }
    // The account's and the org's caps (W2-2), exactly as the approval of a launch checks them, under the lock held here.
    try {
      await refuseOverCaps(ctx, { adAccountId: account.id, currency: account.currency, dailyBudget: plan.dailyBudget, startOn: plan.startOn, endOn: plan.endOn }, base.caps);
    } catch (error) {
      if (error instanceof DomainError && error.code === 'ADS_SPEND_CAP') return skipped('account_cap');
      throw error;
    }
    // The rule's own monthly cap, recomputed in NUMERIC by the database: the one judge the ledger row asks again.
    const { rows: fit } = await sql<{ within: boolean }>`SELECT ludy_ads.autoboost_within_cap(${ruleId}::uuid, ${plan.dailyBudget}::numeric, ${plan.startOn}::date, ${plan.endOn}::date) AS within`.execute(ctx.trx);
    // Over the cap, or worded by the AI: nothing is launched here, a person decides.
    const within = fit[0]?.within === true && !input.aiWorded;
    // The draft is the system's, in the name of the person who approved the rule. Its words are the post's own (a human draft, no AI fields) unless the caller says the AI reworded them.
    const { days, ...columns } = columnsOf(made.plan);
    const draft = await ctx.trx
      .insertInto('ludy_ads.ad_campaign_draft')
      .values({ org_id: ctx.orgId, ad_account_id: account.id, legal_entity_id: account.legalEntityId, ...columns, max_spend: maxSpendOf(plan.dailyBudget, days ?? rule.days), origin: input.aiWorded ? 'ai' : 'human', ai_fields: input.aiWorded ? ['variants'] : [], created_by: rule.approved_by })
      .returning('id')
      .executeTakeFirstOrThrow();
    if (!within) {
      await ctx.trx
        .insertInto('ludy_ads.ad_autoboost_post')
        .values({ org_id: ctx.orgId, rule_id: ruleId, ad_account_id: account.id, legal_entity_id: account.legalEntityId, post_id: postId, outcome: 'needs_approval', draft_id: draft.id, amount: total })
        .execute();
      ctx.audit({ ruleId, postId, outcome: 'needs_approval', draftId: draft.id, adAccountId: account.id, amount: total, currency: account.currency });
      return { outcome: 'needs_approval', draftId: draft.id, amount: total, currency: account.currency };
    }
    // The post row first (it names the draft, so the draft's approval and the ledger row can be judged against the rule), then the approval of the draft and the queued launch.
    await ctx.trx
      .insertInto('ludy_ads.ad_autoboost_post')
      .values({ org_id: ctx.orgId, rule_id: ruleId, ad_account_id: account.id, legal_entity_id: account.legalEntityId, post_id: postId, outcome: 'launched', draft_id: draft.id, amount: total })
      .execute();
    await ctx.trx.updateTable('ludy_ads.ad_campaign_draft').set({ status: 'approved' }).where('org_id', '=', ctx.orgId).where('id', '=', draft.id).execute();
    const launch = await queueLaunch(ctx, {
      draftId: draft.id,
      adAccountId: account.id,
      legalEntityId: account.legalEntityId,
      // The ledger row's proposal is the rule's enable proposal: the standing approval this launch rides on.
      proposalId: rule.proposal_id,
      planHash: planHash(plan, account.id, account.currency),
      currency: account.currency,
      dailyBudget: plan.dailyBudget,
      startOn: plan.startOn,
      endOn: plan.endOn,
      amount: total,
      approverId: rule.approved_by,
      autoboostRuleId: ruleId,
    });
    await ctx.trx.updateTable('ludy_ads.ad_autoboost_post').set({ launch_id: launch.id }).where('org_id', '=', ctx.orgId).where('rule_id', '=', ruleId).where('post_id', '=', postId).execute();
    // The launch job's trigger, as the approval of a launch writes it: ids only; a lost event is queued again by the sweep.
    await ctx.emit(ADS_LAUNCH_QUEUED, { launchId: launch.id, adAccountId: account.id });
    ctx.audit({ ruleId, postId, outcome: 'launched', draftId: draft.id, launchId: launch.id, adAccountId: account.id, amount: total, currency: account.currency, days: rule.days, startOn: plan.startOn, endOn: plan.endOn });
    return { outcome: 'launched', draftId: draft.id, launchId: launch.id, amount: total, currency: account.currency };
  },
});

// The rules of the org (or one account's), what each holds this calendar month of its account, and the posts it dealt with last. Owners and admins read it; it never returns the hash,
// the proposal or a person's id.
export const adsAutoboostState = defineQuery({
  name: 'ads.autoboost.state',
  input: zAdsAutoboostStateInput,
  access: MANAGERS,
  handler: async (ctx: QueryContext, input): Promise<AdsAutoboostRuleView[]> => {
    let q = ctx.trx
      .selectFrom('ludy_ads.ad_autoboost_rule as r')
      .innerJoin('ludy_ads.ad_account as a', (j) => j.onRef('a.org_id', '=', 'r.org_id').onRef('a.id', '=', 'r.ad_account_id'))
      .select([
        'r.id',
        'r.ad_account_id',
        'r.objective',
        'r.audience',
        'r.page_connection_id',
        'r.currency',
        'r.days',
        'r.within_days',
        'a.time_zone',
        sql<boolean>`r.enabled AND r.expires_at > pg_catalog.now()`.as('on'),
        sql<boolean>`r.enabled AND r.expires_at <= pg_catalog.now()`.as('lapsed'),
        sql<string>`r.monthly_cap::text`.as('monthly_cap'),
        sql<string>`r.daily_budget::text`.as('daily_budget'),
        sql<string>`r.threshold::text`.as('threshold'),
        sql<string | null>`r.expires_at::text`.as('expires_at'),
      ])
      .where('r.org_id', '=', ctx.orgId);
    if (input.adAccountId) q = q.where('r.ad_account_id', '=', input.adAccountId.toLowerCase());
    const rules = await q.orderBy('r.id').limit(50).execute();
    const views: AdsAutoboostRuleView[] = [];
    for (const r of rules) {
      const today = todayIn(r.time_zone ?? 'UTC', new Date());
      const from = `${today.slice(0, 7)}-01`;
      const to = addDays(new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)), 1)).toISOString().slice(0, 10), -1);
      // What the rule's launches still commit in this month by the ledger's own definition, NUMERIC all through (the one the cap check uses).
      const { rows } = await sql<{ committed: string }>`SELECT ludy_ads.autoboost_committed(${r.id}::uuid, ${from}::date, ${to}::date)::text AS committed`.execute(ctx.trx);
      const committed = new Decimal(rows[0]?.committed ?? '0');
      const room = Decimal.max(0, new Decimal(r.monthly_cap).minus(committed));
      const posts = await ctx.trx
        .selectFrom('ludy_ads.ad_autoboost_post')
        .select(['post_id', 'outcome', 'refusal', 'created_at', sql<string>`amount::text`.as('amount')])
        .where('org_id', '=', ctx.orgId)
        .where('rule_id', '=', r.id)
        .orderBy('created_at', 'desc')
        .orderBy('id')
        .limit(20)
        .execute();
      views.push({
        id: r.id,
        adAccountId: r.ad_account_id,
        enabled: r.on,
        lapsed: r.lapsed,
        goal: GOAL_OF_OBJECTIVE[r.objective as keyof typeof GOAL_OF_OBJECTIVE],
        audience: r.audience as AdsAutoboostRuleView['audience'],
        pageConnectionId: r.page_connection_id,
        currency: r.currency,
        monthlyCap: r.monthly_cap,
        dailyBudget: r.daily_budget,
        days: r.days,
        threshold: r.threshold,
        withinDays: r.within_days,
        expiresAt: r.expires_at,
        committedThisMonth: committed.toFixed(),
        roomThisMonth: room.toFixed(),
        posts: posts.map((p) => ({ postId: p.post_id, outcome: p.outcome as 'launched' | 'needs_approval' | 'refused', refusal: p.refusal, amount: p.amount, at: new Date(p.created_at).toISOString() })),
      });
    }
    return views;
  },
});

// The rules that may run now, for the sweep (system): on, their 90 days not run out and the approval intact (the database's own judge, ludy_ads.autoboost_standing_now), the org's switches
// on. It returns the values the approval froze, never a person's id or the hash, and the posts the org's rules already dealt with so the sweep asks Social for the rest. The sweep decides
// nothing about money: ads.autoboost.run_one judges every run again under the org's lock.
export const adsAutoboostDue = defineQuery({
  name: 'ads.autoboost.due',
  input: z.strictObject({}),
  access: 'system',
  handler: async (ctx: QueryContext): Promise<AdsAutoboostDueRule[]> => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới đọc được danh sách này');
    const setting = await ctx.trx.selectFrom('ludy_ads.ad_org_setting').select(['write_enabled', 'launches_blocked']).where('org_id', '=', ctx.orgId).orderBy('id').limit(1).executeTakeFirst();
    if (!setting?.write_enabled || setting.launches_blocked) return [];
    const rules = await ctx.trx
      .selectFrom('ludy_ads.ad_autoboost_rule as r')
      .innerJoin('ludy_ads.ad_account as a', (j) => j.onRef('a.org_id', '=', 'r.org_id').onRef('a.id', '=', 'r.ad_account_id'))
      .select(['r.id', 'r.page_connection_id', 'r.objective', 'r.within_days', sql<string>`r.threshold::text`.as('threshold')])
      .where('r.org_id', '=', ctx.orgId)
      .where('r.enabled', '=', true)
      .where('a.write_enabled', '=', true)
      .where(sql<boolean>`ludy_ads.autoboost_standing_now(r.id)`)
      .orderBy('r.id')
      .limit(50)
      .execute();
    if (rules.length === 0) return [];
    const activeHandled = await ctx.trx
      .selectFrom('ludy_ads.ad_autoboost_post')
      .select(['post_id', 'created_at', 'id'])
      .where('org_id', '=', ctx.orgId)
      .where('outcome', '<>', 'refused')
      .orderBy('created_at', 'desc')
      .orderBy('id')
      .limit(500)
      .execute();
    const ruleIds = rules.map((r) => r.id);
    const { rows: refusedRows } = await sql<{ rule_id: string; post_id: string; created_at: Date | string; id: string }>`
      SELECT rule_id, post_id, created_at, id
      FROM (
        SELECT rule_id, post_id, created_at, id,
               ROW_NUMBER() OVER (PARTITION BY rule_id ORDER BY created_at DESC, id) AS rn
        FROM ludy_ads.ad_autoboost_post
        WHERE org_id = ${ctx.orgId}::uuid
          AND outcome = 'refused'
          AND rule_id = ANY (${ruleIds}::uuid[])
      ) ranked
      WHERE rn <= 500
      ORDER BY rule_id, created_at DESC, id`.execute(ctx.trx);
    const refusedByRule = new Map<string, Array<{ post_id: string; created_at: Date | string; id: string }>>();
    for (const row of refusedRows) {
      const list = refusedByRule.get(row.rule_id) ?? [];
      list.push(row);
      refusedByRule.set(row.rule_id, list);
    }
    const handledFor = (ruleId: string): string[] => {
      const refused = refusedByRule.get(ruleId);
      if (!refused || refused.length === 0) return activeHandled.map((h) => h.post_id);
      const merged = [...activeHandled, ...refused].sort((a, b) => {
        const diff = new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
        return diff !== 0 ? diff : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
      const seen = new Set<string>();
      const out: string[] = [];
      for (const h of merged) {
        if (seen.has(h.post_id)) continue;
        seen.add(h.post_id);
        out.push(h.post_id);
        if (out.length >= 500) break;
      }
      return out;
    };
    return rules.map((r) => ({ ruleId: r.id, pageConnectionId: r.page_connection_id, goal: GOAL_OF_OBJECTIVE[r.objective as keyof typeof GOAL_OF_OBJECTIVE], threshold: r.threshold, withinDays: r.within_days, handledPostIds: handledFor(r.id) }));
  },
});

// The posts that went over their rule's cap and still wait for a person (system): the draft is still a draft, the rule is still on, its flight has not started yet, and no request for
// approval of the draft was ever filed (a request that was decided or ran out is not filed again: the person has answered). The sweep files one Inbox item for each, at most 20 a sweep.
export interface AdsAutoboostWaiting {
  postId: string;
  draftId: string;
}
export const adsAutoboostWaiting = defineQuery({
  name: 'ads.autoboost.waiting',
  input: z.strictObject({}),
  access: 'system',
  handler: async (ctx: QueryContext): Promise<AdsAutoboostWaiting[]> => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới đọc được danh sách này');
    const { rows } = await sql<{ post_id: string; draft_id: string }>`
      SELECT b.post_id, b.draft_id
      FROM ludy_ads.ad_autoboost_post b
      JOIN ludy_ads.ad_campaign_draft d ON d.org_id = b.org_id AND d.id = b.draft_id
      JOIN ludy_ads.ad_autoboost_rule r ON r.org_id = b.org_id AND r.id = b.rule_id
      JOIN ludy_ads.ad_account a ON a.org_id = d.org_id AND a.id = d.ad_account_id
      WHERE b.org_id = ${ctx.orgId}::uuid AND b.outcome = 'needs_approval' AND d.status = 'draft' AND r.enabled
        -- Revision 1 is the draft as the run saved it: a person who changed it since (revision 2 and up) is the one to submit it, so the system never files a person's edit as its own.
        AND d.revision = 1
        -- The flight has not started, by the ad account's own calendar (launch_today safely handles NULL or unknown zones).
        AND d.start_on >= ludy_ads.launch_today(a.time_zone)
        AND NOT EXISTS (
          SELECT 1 FROM ludy_kernel.proposal p
          WHERE p.org_id = b.org_id AND p.command = 'ads.campaign.launch' AND p.payload @> pg_catalog.jsonb_build_object('draftId', b.draft_id::text)
        )
      ORDER BY b.created_at, b.id
      LIMIT 20`.execute(ctx.trx);
    return rows.map((r) => ({ postId: r.post_id, draftId: r.draft_id }));
  },
});

// What the system's request for approval of a waiting draft is made of: the same request a person's submit makes (ads.campaign.prepare_launch, one shared function), for a draft that
// an automatic Boost run saved over its cap and nothing else. It writes nothing (a preparer); kernel.proposal.request_system stores the proposal. Asked once per draft.
export const adsAutoboostPrepareApproval = defineCommand({
  name: 'ads.autoboost.prepare_approval',
  input: z.strictObject({ draftId: zId }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input) => {
    requireSystem(ctx);
    const draftId = input.draftId.toLowerCase();
    // The org's lock first (and a refusal while a request of the draft waits), so two sweeps racing for the same draft queue and the second sees the first's proposal.
    await refuseOpenRequest(ctx, 'ads.campaign.launch', { draftId });
    const waiting = await ctx.trx
      .selectFrom('ludy_ads.ad_autoboost_post as b')
      .innerJoin('ludy_ads.ad_autoboost_rule as r', (join) => join.onRef('r.org_id', '=', 'b.org_id').onRef('r.id', '=', 'b.rule_id'))
      .select('b.id')
      .where('b.org_id', '=', ctx.orgId)
      .where('b.draft_id', '=', draftId)
      .where('b.outcome', '=', 'needs_approval')
      .where('r.enabled', '=', true)
      .executeTakeFirst();
    if (!waiting) throw new DomainError('ADS_AUTOBOOST_NOT_WAITING', 409, 'Bản nháp này không phải của một bài đang chờ duyệt vì vượt trần');
    // Only the draft as the run saved it (revision 1): once a person has changed it, it is theirs to submit, and the system never files their edit as its own.
    // Lock the draft row before checking revision = 1 and hold the lock across prepareLaunchOf so a concurrent edit cannot bump the revision between check and prepare.
    const saved = await ctx.trx
      .selectFrom('ludy_ads.ad_campaign_draft')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', draftId)
      .where('revision', '=', 1)
      .where('status', '=', 'draft')
      .forUpdate()
      .executeTakeFirst();
    if (!saved) throw new DomainError('ADS_AUTOBOOST_NOT_WAITING', 409, 'Bản nháp này đã được sửa nên người dùng tự gửi duyệt');
    const asked = await sql`SELECT 1 FROM ludy_kernel.proposal WHERE org_id = ${ctx.orgId}::uuid AND command = 'ads.campaign.launch' AND payload @> ${JSON.stringify({ draftId })}::jsonb LIMIT 1`.execute(ctx.trx);
    if (asked.rows.length > 0) throw new DomainError('ADS_REQUEST_OPEN', 409, 'Bản nháp này đã được gửi duyệt');
    const prepared = await prepareLaunchOf(ctx, draftId);
    if (prepared.payload.revision !== 1) throw new DomainError('ADS_AUTOBOOST_NOT_WAITING', 409, 'Bản nháp này đã được sửa nên người dùng tự gửi duyệt');
    return prepared;
  },
});

export const autoboostCommands = [adsAutoboostPrepareEnable, adsAutoboostEnable, adsAutoboostDisable, adsAutoboostRunOne, adsAutoboostPrepareApproval];
export const autoboostQueries = [adsAutoboostState, adsAutoboostDue, adsAutoboostWaiting];
