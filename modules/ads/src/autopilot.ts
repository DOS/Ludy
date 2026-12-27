// SPDX-License-Identifier: AGPL-3.0-only
// Autonomous Ad Budget Optimization and Stop-Loss Guardrails Engine (Uy Autopilot, #13209, Wave K4).
//
// Safety architecture:
//   - Policy activation or parameter updates require an approved R3 proposal (`ads.autopilot.policy_activate`,
//     verified by DB trigger `ludy_ads.autopilot_policy_guard` against canonical SHA-256 `policy_hash` and `monthly_cap`).
//   - Policy pause and revoke are immediate R2 commands (no approval needed).
//   - `ads.autopilot.run` evaluates standing policies deterministically (works 100% with AI off) and enforces
//     lower-first paired rebalance: Phase 1 queues ONLY loser `budget_lower` via `ludy_ads.autopilot_queue_manage_change`;
//     Phase 2 queues winner `budget_raise` (<= confirmed lowered amount) ONLY after loser `budget_lower` is `applied`
//     and caps + standing policy still pass.
//   - Zero direct `insertInto('ludy_ads.ad_manage_change')` or `ctx.emit('ads.manage.queued')` here: all manage-change
//     writes route through `ludy_ads.autopilot_queue_manage_change` (guarded by `manage_change_guard` ENABLE ALWAYS).
import { Decimal } from 'decimal.js';
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  ADS_AUTOPILOT_POLICY_ACTIVATE_COMMAND,
  ADS_AUTOPILOT_POLICY_ACTIVATE_KIND,
  zAdsAutopilotActionsInput,
  zAdsAutopilotPolicyActivatePayload,
  zAdsAutopilotPolicyPauseInput,
  zAdsAutopilotPolicyProposeInput,
  zAdsAutopilotPolicyRevokeInput,
  zId,
  type AdsAutopilotActionKind,
  type AdsAutopilotActionState,
  type AdsAutopilotActionView,
  type AdsAutopilotPausedReason,
  type AdsAutopilotPolicyStatus,
  type AdsAutopilotPolicyView,
  type AdsAutopilotReasonCode,
  type AdsAutopilotStateView,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { autopilotPolicyHash, evaluateAutopilotAccount, type AutopilotLaunchMetric } from './autopilot-rules.ts';
import {
  computeLivePreservedLoserSavings,
  isLaunchDelivering,
  isLoserStillDelivering,
  loadAuthoritativeAccountSpend,
} from './autopilot-safety.ts';
import { accountOf } from './campaign-draft.ts';
import { addDays, currencyDecimals, todayIn } from './domain.ts';
import { launchAccountOf, launchSelect } from './launch-run.ts';
import { capCurrencyProblem, manageCapsProblems } from './manage.ts';
import { BUDGET_KINDS, heldValues, objectStatusOf, unclearOpen } from './manage-rules.ts';
import { changesOf, changesOfMany, objectsOf, objectsOfMany } from './manage-state.ts';
import { currentSetting, lockedSetting, onlyApproved, refuseOpenRequest, settingUnchanged } from './write.ts';

const POLICY_PAGE_SIZE = 50;
const LAUNCH_PAGE_SIZE = 200;
const MAX_AUTO_PAUSE_RETRIES = 3;

// Resolves the idempotency key for an auto_pause decision, allowing bounded same-day retries after
// failed or system-cancelled attempts while honoring a person's explicit cancel (`code === 'cancelled'`).
async function resolveAutoPauseIdempotencyKey(
  ctx: Pick<CommandContext, 'trx' | 'orgId'>,
  baseKey: string,
): Promise<string | null> {
  const candidates = [baseKey];
  for (let attempt = 1; attempt <= MAX_AUTO_PAUSE_RETRIES; attempt++) {
    candidates.push(`${baseKey}:r${attempt}`);
  }
  const existing = await ctx.trx
    .selectFrom('ludy_ads.ad_autopilot_action')
    .select(['idempotency_key', 'state', 'manage_change_ids'])
    .where('org_id', '=', ctx.orgId)
    .where('idempotency_key', 'in', candidates)
    .execute();
  if (existing.length === 0) return baseKey;

  const byKey = new Map(existing.map((row) => [row.idempotency_key, row]));
  let highestIdx = -1;
  let latest: (typeof existing)[number] | undefined;
  for (let i = 0; i < candidates.length; i++) {
    const found = byKey.get(candidates[i] as string);
    if (found) {
      highestIdx = i;
      latest = found;
    }
  }
  if (!latest) return baseKey;
  if (highestIdx >= MAX_AUTO_PAUSE_RETRIES) return null;

  if (latest.state === 'failed') {
    return candidates[highestIdx + 1] ?? null;
  }
  if (latest.state === 'cancelled') {
    const changeId = latest.manage_change_ids?.[0];
    if (changeId) {
      const change = await ctx.trx
        .selectFrom('ludy_ads.ad_manage_change')
        .select(['code'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', changeId)
        .executeTakeFirst();
      // Respect a person cancelling the pause via ads.manage.cancel (`code === 'cancelled'`).
      if (change?.code === 'cancelled') return null;
    }
    return candidates[highestIdx + 1] ?? null;
  }
  return null;
}

const OWNERS: readonly MemberRole[] = ['owner'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];

const requireSystem = (ctx: Pick<CommandContext, 'actor'>) => {
  if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới được thực hiện thao tác này');
};

function checkMoneyDecimals(amount: string, currency: string, field: string): void {
  const maxPlaces = Math.min(currencyDecimals(currency), 2);
  if (new Decimal(amount).decimalPlaces() > maxPlaces) {
    throw new DomainError(
      'ADS_AUTOPILOT_DECIMALS',
      422,
      `Số tiền ở mục ${field} có phần lẻ nhỏ hơn đơn vị nhỏ nhất của ${currency}`,
      { field, currency },
    );
  }
}

async function refusePolicyUnready(
  ctx: Pick<CommandContext, 'trx' | 'orgId'>,
  account: Awaited<ReturnType<typeof accountOf>>,
  input: {
    weeklyCap: string;
    monthlyCap: string;
    targetCpa: string | null;
    maxZeroResultSpend: string;
  },
): Promise<{ currency: string; resultKind: string; settingUpdatedAt: string }> {
  const setting = await currentSetting(ctx);
  if (!setting?.write_enabled) {
    throw new DomainError('ADS_AUTOPILOT_OFF', 409, 'Việc chạy quảng cáo đang tắt cho tổ chức nên chưa thể bật Uy Autopilot');
  }
  if (setting.launches_blocked) {
    throw new DomainError('ADS_AUTOPILOT_BLOCKED', 409, 'Việc chạy quảng cáo đang bị chặn; chủ sở hữu cần mở lại trước');
  }
  if (!account.writeEnabled) {
    throw new DomainError('ADS_AUTOPILOT_ACCOUNT_OFF', 409, 'Tài khoản quảng cáo này chưa được bật quyền ghi');
  }
  if (account.currency === null || account.timeZone === null) {
    throw new DomainError('ADS_AUTOPILOT_ACCOUNT_NOT_READY', 409, 'Tài khoản quảng cáo này chưa đồng bộ đơn vị tiền hoặc múi giờ; hãy đồng bộ trước');
  }
  if (account.resultKind === null) {
    throw new DomainError('ADS_AUTOPILOT_RESULT_KIND_REQUIRED', 409, 'Tài khoản quảng cáo này chưa chọn loại kết quả chính; hãy chọn mục tiêu kết quả trước khi bật Autopilot');
  }
  checkMoneyDecimals(input.weeklyCap, account.currency, 'weeklyCap');
  checkMoneyDecimals(input.monthlyCap, account.currency, 'monthlyCap');
  checkMoneyDecimals(input.maxZeroResultSpend, account.currency, 'maxZeroResultSpend');
  if (input.targetCpa !== null) checkMoneyDecimals(input.targetCpa, account.currency, 'targetCpa');
  return { currency: account.currency, resultKind: account.resultKind, settingUpdatedAt: setting.updated_at_text };
}

// Preparer (R1, owners): validates policy parameters and builds an R3 proposal for Inbox approval.
export const adsAutopilotPolicyPropose = defineCommand({
  name: 'ads.autopilot.policy_propose',
  input: zAdsAutopilotPolicyProposeInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: OWNERS,
  target: (input) => ({ type: 'ads.ad_account', id: input.adAccountId }),
  handler: async (ctx, input) => {
    const adAccountId = input.adAccountId.toLowerCase();
    await refuseOpenRequest(ctx, ADS_AUTOPILOT_POLICY_ACTIVATE_COMMAND, { adAccountId });
    const account = await accountOf(ctx, adAccountId, true);
    const targetCpa = input.targetCpa ?? null;
    const targetRoas = input.targetRoas ?? null;
    if (targetRoas !== null) {
      throw new DomainError(
        'ADS_AUTOPILOT_ROAS_UNSUPPORTED',
        422,
        'ROAS mục tiêu hiện chưa khả dụng vì dữ liệu chi tiêu quảng cáo chưa có doanh thu quy đổi theo từng chiến dịch; hãy dùng CPA mục tiêu hoặc ngưỡng chi 0 kết quả',
      );
    }
    const expiresAt = input.expiresAt ?? null;
    if (expiresAt !== null && Date.parse(expiresAt) <= ctx.now.getTime()) {
      throw new DomainError('ADS_AUTOPILOT_EXPIRED', 422, 'Thời điểm hết hạn chính sách phải ở tương lai');
    }
    const { currency, resultKind, settingUpdatedAt } = await refusePolicyUnready(ctx, account, {
      weeklyCap: input.weeklyCap,
      monthlyCap: input.monthlyCap,
      targetCpa,
      maxZeroResultSpend: input.maxZeroResultSpend,
    });
    const policyHash = autopilotPolicyHash({
      adAccountId,
      currency,
      resultKind,
      weeklyCap: input.weeklyCap,
      monthlyCap: input.monthlyCap,
      targetCpa,
      targetRoas,
      maxZeroResultSpend: input.maxZeroResultSpend,
      autoPauseEnabled: input.autoPauseEnabled,
      autoRebalanceEnabled: input.autoRebalanceEnabled,
      maxShiftPct: input.maxShiftPct,
      expiresAt,
    });
    const existing = await ctx.trx
      .selectFrom('ludy_ads.ad_autopilot_policy')
      .select(['status', 'policy_hash', sql<boolean>`ludy_ads.autopilot_standing_now(id)`.as('standing')])
      .where('org_id', '=', ctx.orgId)
      .where('ad_account_id', '=', adAccountId)
      .executeTakeFirst();
    if (existing?.status === 'active' && existing.standing === true && existing.policy_hash === policyHash) {
      throw new DomainError('ADS_AUTOPILOT_UNCHANGED', 409, 'Chính sách Uy Autopilot này đang hoạt động với đúng cấu hình như vậy');
    }
    const capSummary = input.autoPauseEnabled
      ? `trần tuần ${input.weeklyCap} / tháng ${input.monthlyCap} ${currency}`
      : `giới hạn tự phân bổ tuần ${input.weeklyCap} / tháng ${input.monthlyCap} ${currency} (không tự tắt chiến dịch)`;
    return {
      kind: ADS_AUTOPILOT_POLICY_ACTIVATE_KIND,
      command: ADS_AUTOPILOT_POLICY_ACTIVATE_COMMAND,
      title: `Bật Uy Autopilot cho ${account.name.slice(0, 120)}: ${capSummary}`.slice(0, 300),
      payload: zAdsAutopilotPolicyActivatePayload.parse({
        adAccountId,
        adAccountName: account.name.slice(0, 200),
        currency,
        resultKind,
        amount: input.monthlyCap,
        weeklyCap: input.weeklyCap,
        monthlyCap: input.monthlyCap,
        targetCpa,
        targetRoas,
        maxZeroResultSpend: input.maxZeroResultSpend,
        autoPauseEnabled: input.autoPauseEnabled,
        autoRebalanceEnabled: input.autoRebalanceEnabled,
        maxShiftPct: input.maxShiftPct,
        expiresAt,
        policyHash,
        settingUpdatedAt,
      }),
      legalEntityId: account.legalEntityId,
    };
  },
});

// Approved R3 proposal command (`access: 'proposal'`): activates or updates the standing guardrail policy.
// DB trigger `ludy_ads.autopilot_policy_guard` enforces approved proposal hash + monthly_cap matching.
export const adsAutopilotPolicyActivate = defineCommand({
  name: ADS_AUTOPILOT_POLICY_ACTIVATE_COMMAND,
  input: z.object({ payload: zAdsAutopilotPolicyActivatePayload, acceptFailedChecks: z.boolean().default(false) }),
  risk: 'R3',
  sideEffect: 'financial',
  access: 'proposal',
  proposalKind: ADS_AUTOPILOT_POLICY_ACTIVATE_KIND,
  target: (input) => ({ type: 'ads.ad_account', id: input.payload.adAccountId }),
  handler: async (ctx, { payload }): Promise<{ policyId: string; adAccountId: string; monthlyCap: string; currency: string }> => {
    if (!ctx.proposalId || ctx.actor.type !== 'user') throw onlyApproved();
    const setting = await lockedSetting(ctx);
    if (!setting.write_enabled) {
      throw new DomainError('ADS_AUTOPILOT_OFF', 409, 'Việc chạy quảng cáo đã tắt cho tổ chức; không thể kích hoạt Uy Autopilot');
    }
    if (setting.launches_blocked) {
      throw new DomainError('ADS_AUTOPILOT_BLOCKED', 409, 'Việc chạy quảng cáo đang bị chặn; chủ sở hữu cần mở lại trước');
    }
    if (!(await settingUnchanged(ctx, setting.id, payload.settingUpdatedAt))) {
      throw new DomainError('ADS_SWITCH_CHANGED', 409, 'Công tắc chạy quảng cáo của tổ chức đã thay đổi từ lúc đề xuất được tạo; hãy tạo đề xuất mới');
    }
    if (payload.targetRoas !== null) {
      throw new DomainError(
        'ADS_AUTOPILOT_ROAS_UNSUPPORTED',
        422,
        'ROAS mục tiêu hiện chưa khả dụng; hãy tạo đề xuất mới với CPA mục tiêu hoặc ngưỡng chi 0 kết quả',
      );
    }
    const adAccountId = payload.adAccountId.toLowerCase();
    const expectedHash = autopilotPolicyHash({
      adAccountId,
      currency: payload.currency,
      resultKind: payload.resultKind,
      weeklyCap: payload.weeklyCap,
      monthlyCap: payload.monthlyCap,
      targetCpa: payload.targetCpa,
      targetRoas: payload.targetRoas,
      maxZeroResultSpend: payload.maxZeroResultSpend,
      autoPauseEnabled: payload.autoPauseEnabled,
      autoRebalanceEnabled: payload.autoRebalanceEnabled,
      maxShiftPct: payload.maxShiftPct,
      expiresAt: payload.expiresAt,
    });
    if (expectedHash !== payload.policyHash || new Decimal(payload.amount).cmp(payload.monthlyCap) !== 0) {
      throw new DomainError('ADS_AUTOPILOT_CHANGED', 409, 'Nội dung đề xuất không khớp với mã băm chính sách; hãy tạo đề xuất mới');
    }
    const account = await accountOf(ctx, adAccountId, true);
    if (!account.writeEnabled || account.currency !== payload.currency || account.resultKind !== payload.resultKind) {
      throw new DomainError('ADS_AUTOPILOT_ACCOUNT_OFF', 409, 'Tài khoản quảng cáo không còn đủ điều kiện bật Uy Autopilot');
    }
    const proposal = await ctx.trx
      .selectFrom('ludy_kernel.proposal')
      .select('legal_entity_id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', ctx.proposalId)
      .executeTakeFirst();
    if (proposal?.legal_entity_id !== account.legalEntityId) {
      throw new DomainError('ADS_AUTOPILOT_CHANGED', 409, 'Tài khoản đã đổi pháp nhân từ lúc đề xuất được tạo; hãy tạo đề xuất mới');
    }

    const rowValues = {
      weekly_cap: payload.weeklyCap,
      monthly_cap: payload.monthlyCap,
      currency: payload.currency,
      result_kind: payload.resultKind,
      target_cpa: payload.targetCpa,
      target_roas: payload.targetRoas,
      max_zero_result_spend: payload.maxZeroResultSpend,
      auto_pause_enabled: payload.autoPauseEnabled,
      auto_rebalance_enabled: payload.autoRebalanceEnabled,
      max_shift_pct: payload.maxShiftPct,
      status: 'active' as const,
      paused_reason: null,
      policy_hash: payload.policyHash,
      proposal_id: ctx.proposalId,
      approved_by: ctx.actor.userId,
      approved_at: ctx.now,
      expires_at: payload.expiresAt ? new Date(payload.expiresAt) : null,
    };

    const existing = await ctx.trx
      .selectFrom('ludy_ads.ad_autopilot_policy')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('ad_account_id', '=', adAccountId)
      .forUpdate()
      .executeTakeFirst();

    let policyId: string;
    if (existing) {
      await ctx.trx
        .updateTable('ludy_ads.ad_autopilot_policy')
        .set(rowValues)
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
      policyId = existing.id;
    } else {
      const inserted = await ctx.trx
        .insertInto('ludy_ads.ad_autopilot_policy')
        .values({
          org_id: ctx.orgId,
          ad_account_id: adAccountId,
          legal_entity_id: account.legalEntityId,
          ...rowValues,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      policyId = inserted.id;
    }

    ctx.audit({
      policyId,
      adAccountId,
      weeklyCap: payload.weeklyCap,
      monthlyCap: payload.monthlyCap,
      currency: payload.currency,
      autoPauseEnabled: payload.autoPauseEnabled,
      autoRebalanceEnabled: payload.autoRebalanceEnabled,
      maxShiftPct: payload.maxShiftPct,
      policyHash: payload.policyHash,
      renewed: existing !== undefined,
    });
    return { policyId, adAccountId, monthlyCap: payload.monthlyCap, currency: payload.currency };
  },
});

// Immediate pause (R2, owners & admins, no approval required).
export const adsAutopilotPolicyPause = defineCommand({
  name: 'ads.autopilot.policy_pause',
  input: zAdsAutopilotPolicyPauseInput,
  risk: 'R2',
  sideEffect: 'external',
  access: MANAGERS,
  target: (input) => ({ type: 'ads.ad_account', id: input.adAccountId }),
  handler: async (ctx, input): Promise<{ policyId: string; status: AdsAutopilotPolicyStatus }> => {
    await lockedSetting(ctx);
    const adAccountId = input.adAccountId.toLowerCase();
    const policy = await ctx.trx
      .selectFrom('ludy_ads.ad_autopilot_policy')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('ad_account_id', '=', adAccountId)
      .forUpdate()
      .executeTakeFirst();
    if (!policy) throw new DomainError('ADS_AUTOPILOT_NOT_FOUND', 404, 'Tài khoản này chưa có chính sách Uy Autopilot');
    if (policy.status === 'active') {
      await ctx.trx
        .updateTable('ludy_ads.ad_autopilot_policy')
        .set({ status: 'paused', paused_reason: 'manual_pause' })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', policy.id)
        .execute();
    }
    ctx.audit({ policyId: policy.id, adAccountId, previousStatus: policy.status, haltReason: 'manual_pause' });
    return { policyId: policy.id, status: policy.status === 'active' ? 'paused' : (policy.status as AdsAutopilotPolicyStatus) };
  },
});

// Immediate revoke (R2, owners & admins, no approval required).
export const adsAutopilotPolicyRevoke = defineCommand({
  name: 'ads.autopilot.policy_revoke',
  input: zAdsAutopilotPolicyRevokeInput,
  risk: 'R2',
  sideEffect: 'external',
  access: MANAGERS,
  target: (input) => ({ type: 'ads.ad_account', id: input.adAccountId }),
  handler: async (ctx, input): Promise<{ policyId: string; status: 'revoked' }> => {
    await lockedSetting(ctx);
    const adAccountId = input.adAccountId.toLowerCase();
    const policy = await ctx.trx
      .selectFrom('ludy_ads.ad_autopilot_policy')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('ad_account_id', '=', adAccountId)
      .forUpdate()
      .executeTakeFirst();
    if (!policy) throw new DomainError('ADS_AUTOPILOT_NOT_FOUND', 404, 'Tài khoản này chưa có chính sách Uy Autopilot');
    if (policy.status !== 'revoked') {
      await ctx.trx
        .updateTable('ludy_ads.ad_autopilot_policy')
        .set({ status: 'revoked', paused_reason: 'policy_revoked' })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', policy.id)
        .execute();
    }
    ctx.audit({ policyId: policy.id, adAccountId, previousStatus: policy.status, haltReason: 'policy_revoked' });
    return { policyId: policy.id, status: 'revoked' };
  },
});

async function queueAutopilotManageChange(
  ctx: Pick<CommandContext, 'trx'>,
  params: {
    actionId: string;
    launchId: string;
    adAccountId: string;
    legalEntityId: string;
    kind: 'pause' | 'budget_lower' | 'budget_raise';
    slot: 'campaign' | 'ad_set';
    level: 'campaign' | 'ad_set';
    objectId: string;
    fromBudget: string | null;
    toBudget: string | null;
  },
): Promise<string> {
  const { rows } = await sql<{ id: string }>`
    SELECT ludy_ads.autopilot_queue_manage_change(
      ${params.actionId}::uuid,
      ${params.launchId}::uuid,
      ${params.adAccountId}::uuid,
      ${params.legalEntityId}::uuid,
      ${params.kind}::text,
      ${params.slot}::text,
      ${params.level}::text,
      ${params.objectId}::text,
      ${params.fromBudget}::numeric,
      ${params.toBudget}::numeric
    )::text AS id`.execute(ctx.trx);
  return (rows[0] as { id: string }).id;
}

export interface AdsAutopilotNoteCandidate {
  actionId: string;
  adAccountId: string;
  actionKind: AdsAutopilotActionKind;
  reasonCode: AdsAutopilotReasonCode;
  spendDelta: string;
  currency: string;
  metricsSnapshot: Record<string, unknown>;
}

export interface AdsAutopilotRunResult {
  policiesExpired: number;
  policiesEvaluated: number;
  actionsCreated: number;
  actionsReconciled: number;
  queuedChangeIds: string[];
  noteCandidates: AdsAutopilotNoteCandidate[];
}

export const adsAutopilotRun = defineCommand({
  name: 'ads.autopilot.run',
  input: z.strictObject({
    adAccountId: zId.optional(),
    windowDays: z.number().int().min(1).max(30).default(7),
  }),
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  target: (input) => (input.adAccountId ? { type: 'ads.ad_account', id: input.adAccountId } : null),
  handler: async (ctx, input): Promise<AdsAutopilotRunResult> => {
    requireSystem(ctx);
    const filterAccountId = input.adAccountId?.toLowerCase();
    const setting = await lockedSetting(ctx);

    const queuedChangeIds: string[] = [];
    const noteCandidates: AdsAutopilotNoteCandidate[] = [];
    let policiesExpired = 0;
    let policiesEvaluated = 0;
    let actionsCreated = 0;
    let actionsReconciled = 0;

    // Step 1: Expire elapsed active policies.
    let expireQ = ctx.trx
      .updateTable('ludy_ads.ad_autopilot_policy')
      .set({ status: 'expired', paused_reason: 'policy_expired' })
      .where('org_id', '=', ctx.orgId)
      .where('status', '=', 'active')
      .where('expires_at', 'is not', null)
      .where('expires_at', '<=', ctx.now);
    if (filterAccountId) expireQ = expireQ.where('ad_account_id', '=', filterAccountId);
    const expiredRows = await expireQ.returning('id').execute();
    policiesExpired = expiredRows.length;

    // Step 2: Reconcile all open actions (including Phase 2 lower-first winner raise) via keyset pagination so
    // stuck `unclear` rows can never starve newer open actions.
    // Track launches participating in any still-open auto_rebalance so Step 3 never stacks a second decision on them.
    const openRebalanceLaunchIds = new Set<string>();
    const markOpenRebalanceLaunches = (snapshot: Record<string, unknown>) => {
      if (typeof snapshot.loserLaunchId === 'string') openRebalanceLaunchIds.add(snapshot.loserLaunchId.toLowerCase());
      if (typeof snapshot.winnerLaunchId === 'string') openRebalanceLaunchIds.add(snapshot.winnerLaunchId.toLowerCase());
    };

    // Track account time zones across Step 2 and Step 3 for consistent local-day notification dedupe.
    const accountTimeZones = new Map<string, string>();
    const timeZoneForAccount = async (adAccountId: string): Promise<string> => {
      const cached = accountTimeZones.get(adAccountId);
      if (cached) return cached;
      const row = await ctx.trx
        .selectFrom('ludy_ads.ad_account')
        .select('time_zone')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', adAccountId)
        .executeTakeFirst();
      const tz = row?.time_zone ?? 'Asia/Ho_Chi_Minh';
      accountTimeZones.set(adAccountId, tz);
      return tz;
    };
    // Dedupe zero-PII autopilot pause notifications per (adAccountId, day) within one sweep,
    // preferring `budget_cap_reached` when multiple pause reasons reconcile on the same account.
    const appliedPauseNotices = new Map<
      string,
      { adAccountId: string; legalEntityId: string; reasonCode: AdsAutopilotReasonCode; day: string }
    >();

    const RECONCILE_PAGE_SIZE = 100;
    let lastOpenActionId: string | null = null;
    let hasMoreOpenActions = true;
    while (hasMoreOpenActions) {
      let openQ = ctx.trx
        .selectFrom('ludy_ads.ad_autopilot_action')
        .select([
          'id',
          'policy_id',
          'ad_account_id',
          'legal_entity_id',
          'action_kind',
          'reason_code',
          'policy_hash',
          'policy_proposal_id',
          'state',
          'manage_change_ids',
          'metrics_snapshot',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('state', 'in', ['queued', 'pending_lower', 'pending_raise']);
      if (filterAccountId) openQ = openQ.where('ad_account_id', '=', filterAccountId);
      if (lastOpenActionId) openQ = openQ.where('id', '>', lastOpenActionId);
      const openActions = await openQ.orderBy('id', 'asc').limit(RECONCILE_PAGE_SIZE).forUpdate().execute();
      if (openActions.length === 0) break;
      lastOpenActionId = openActions[openActions.length - 1]!.id;
      hasMoreOpenActions = openActions.length === RECONCILE_PAGE_SIZE;

      for (const action of openActions) {
      const changeIds = action.manage_change_ids ?? [];
      if (action.state === 'queued') {
        const changeId = changeIds[0];
        if (!changeId) continue;
        const change = await ctx.trx
          .selectFrom('ludy_ads.ad_manage_change')
          .select(['state'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', changeId)
          .executeTakeFirst();
        if (!change || change.state === 'queued' || change.state === 'unclear') continue;
        const nextState: AdsAutopilotActionState =
          change.state === 'applied' ? 'applied' : change.state === 'cancelled' ? 'cancelled' : 'failed';
        await ctx.trx
          .updateTable('ludy_ads.ad_autopilot_action')
          .set({
            state: nextState,
            ...(nextState !== 'applied' ? { spend_delta: '0' } : {}),
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', action.id)
          .execute();
        actionsReconciled++;
        if (nextState === 'applied' && action.action_kind === 'auto_pause') {
          const tz = await timeZoneForAccount(action.ad_account_id);
          const day = todayIn(tz, ctx.now);
          const noticeKey = `${action.ad_account_id}:${day}`;
          const reasonCode = action.reason_code as AdsAutopilotReasonCode;
          const prev = appliedPauseNotices.get(noticeKey);
          if (!prev || reasonCode === 'budget_cap_reached') {
            appliedPauseNotices.set(noticeKey, {
              adAccountId: action.ad_account_id,
              legalEntityId: action.legal_entity_id,
              reasonCode,
              day,
            });
          }
        }
        continue;
      }

      if (action.state === 'pending_lower' && action.action_kind === 'auto_rebalance') {
        const snapshot = (action.metrics_snapshot ?? {}) as Record<string, unknown>;
        const loserChangeId = changeIds[0];
        if (!loserChangeId) {
          markOpenRebalanceLaunches(snapshot);
          continue;
        }
        const loserChange = await ctx.trx
          .selectFrom('ludy_ads.ad_manage_change')
          .select([
            'state',
            'launch_id',
            'seq',
            sql<string | null>`from_budget::text`.as('from_budget'),
            sql<string | null>`to_budget::text`.as('to_budget'),
          ])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', loserChangeId)
          .executeTakeFirst();
        if (!loserChange || loserChange.state === 'queued' || loserChange.state === 'unclear') {
          // Wait for queued or unclear loser lower to settle before deciding Phase 2.
          markOpenRebalanceLaunches(snapshot);
          continue;
        }

        if (loserChange.state === 'failed' || loserChange.state === 'cancelled') {
          // Lower-first safety invariant: loser lower did NOT succeed -> NEVER raise winner.
          await ctx.trx
            .updateTable('ludy_ads.ad_autopilot_action')
            .set({
              state: loserChange.state === 'cancelled' ? 'cancelled' : 'failed',
              spend_delta: '0',
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', action.id)
            .execute();
          actionsReconciled++;
          continue;
        }

        // Loser lower is confirmed `applied`. Compute confirmed lowered amount in Decimal.
        const confirmedLowered =
          loserChange.from_budget !== null && loserChange.to_budget !== null
            ? new Decimal(loserChange.from_budget).minus(loserChange.to_budget)
            : new Decimal(0);
        const partialDelta = confirmedLowered.neg().toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);

        const settlePartialOnly = async () => {
          await ctx.trx
            .updateTable('ludy_ads.ad_autopilot_action')
            .set({ state: 'partial_lower_only', spend_delta: partialDelta })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', action.id)
            .execute();
          actionsReconciled++;
        };

        if (confirmedLowered.lte(0)) {
          await settlePartialOnly();
          continue;
        }

        const { rows: policyRows } = await sql<{
          standing: boolean;
          policy_hash: string;
          proposal_id: string | null;
          weekly_cap: string;
          monthly_cap: string;
          auto_rebalance_enabled: boolean;
        }>`
          SELECT
            ludy_ads.autopilot_standing_now(ap.id) AS standing,
            ap.policy_hash,
            ap.proposal_id,
            ap.weekly_cap::text AS weekly_cap,
            ap.monthly_cap::text AS monthly_cap,
            ap.auto_rebalance_enabled
          FROM ludy_ads.ad_autopilot_policy ap
          WHERE ap.org_id = ${ctx.orgId}::uuid AND ap.id = ${action.policy_id}::uuid`.execute(ctx.trx);
        const activePolicy = policyRows[0];
        if (
          !activePolicy ||
          activePolicy.standing !== true ||
          !activePolicy.auto_rebalance_enabled ||
          activePolicy.policy_hash !== action.policy_hash ||
          activePolicy.proposal_id !== action.policy_proposal_id ||
          !setting.write_enabled ||
          setting.launches_blocked
        ) {
          await settlePartialOnly();
          continue;
        }

        const winnerLaunchId = typeof snapshot.winnerLaunchId === 'string' ? snapshot.winnerLaunchId.toLowerCase() : null;
        const plannedShiftRaw = typeof snapshot.plannedShift === 'string' ? snapshot.plannedShift : null;
        if (!winnerLaunchId || winnerLaunchId === loserChange.launch_id || !plannedShiftRaw) {
          await settlePartialOnly();
          continue;
        }

        const winnerLaunch = await launchSelect(ctx).where('id', '=', winnerLaunchId).forUpdate().executeTakeFirst();
        if (!winnerLaunch || winnerLaunch.state !== 'live' || winnerLaunch.ad_account_id !== action.ad_account_id) {
          await settlePartialOnly();
          continue;
        }
        const winnerObjects = await objectsOf(ctx, winnerLaunch.id);
        const winnerAdSet = winnerObjects.find((o) => o.slot === 'ad_set');
        if (!winnerAdSet || (winnerAdSet.level !== 'campaign' && winnerAdSet.level !== 'ad_set')) {
          await settlePartialOnly();
          continue;
        }
        const winnerChanges = await changesOf(ctx, winnerLaunch.id);
        if (!isLaunchDelivering(winnerObjects, winnerChanges)) {
          await settlePartialOnly();
          continue;
        }
        if (winnerChanges.some((c) => c.state === 'queued' && c.kind.startsWith('budget_')) || unclearOpen(winnerChanges, BUDGET_KINDS)) {
          markOpenRebalanceLaunches(snapshot);
          continue; // Wait for unrelated open/unclear budget change on winner to settle.
        }
        const foundAccount = await launchAccountOf(ctx, action.ad_account_id);
        if (!foundAccount || !foundAccount.account.write_enabled || !foundAccount.account.time_zone) {
          await settlePartialOnly();
          continue;
        }
        const today = todayIn(foundAccount.account.time_zone, ctx.now);
        const minFreshDay = addDays(today, -1);
        const syncedRow = await ctx.trx
          .selectFrom('ludy_ads.ad_account')
          .select([sql<string | null>`synced_through::text`.as('synced_through')])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', action.ad_account_id)
          .executeTakeFirst();
        if (!syncedRow?.synced_through || syncedRow.synced_through < minFreshDay) {
          await settlePartialOnly();
          continue;
        }
        const winnerHeld = heldValues({ dailyBudget: winnerLaunch.daily_budget, endOn: winnerLaunch.end_text }, winnerChanges);
        const loserLaunch = await launchSelect(ctx).where('id', '=', loserChange.launch_id).executeTakeFirst();
        if (!loserLaunch || loserLaunch.state !== 'live') {
          await settlePartialOnly();
          continue;
        }
        const [loserObjects, loserChanges] = await Promise.all([
          objectsOf(ctx, loserLaunch.id),
          changesOf(ctx, loserLaunch.id),
        ]);
        const loserSeq = Number(loserChange.seq);
        if (
          !isLaunchDelivering(loserObjects, loserChanges.filter((c) => c.seq < loserSeq)) ||
          !isLoserStillDelivering(loserObjects, loserChanges)
        ) {
          await settlePartialOnly();
          continue;
        }
        // Re-verify live remaining savings on the loser launch right now (guards against owner/other
        // changes restoring or raising the loser budget after Phase 1) and enforce remaining-days conservation.
        const loserSavings = computeLivePreservedLoserSavings({
          loserLedger: { dailyBudget: loserLaunch.daily_budget, endOn: loserLaunch.end_text },
          loserChanges,
          loserChangeSeq: loserSeq,
          loserFromBudget: loserChange.from_budget,
          loserToBudget: loserChange.to_budget,
          winnerEndOn: winnerHeld.endOn,
          today,
        });
        const decimals = Math.min(currencyDecimals(winnerLaunch.currency), 2);
        const plannedShift = new Decimal(plannedShiftRaw);
        const actualShift = Decimal.min(loserSavings.maxAllowedWinnerRaise, plannedShift).toDecimalPlaces(decimals, Decimal.ROUND_DOWN);
        if (actualShift.lte(0)) {
          await settlePartialOnly();
          continue;
        }
        const winnerFrom = new Decimal(winnerHeld.dailyBudget);
        const winnerTo = winnerFrom.plus(actualShift);
        const winnerToText = decimals === 0 ? winnerTo.toFixed(0) : winnerTo.toFixed(decimals);
        const winnerFromText = decimals === 0 ? winnerFrom.toFixed(0) : winnerFrom.toFixed(decimals);

        // Enforce approved policy weeklyCap and monthlyCap using authoritative level='account' spend;
        // fail closed when authoritative account-level spend rows are missing for the active sync window.
        const accountSpend = await loadAuthoritativeAccountSpend(ctx, action.ad_account_id, action.legal_entity_id, today);
        if (
          !accountSpend.hasAuthoritativeAccountRows ||
          accountSpend.weeklySpend.plus(actualShift).gt(activePolicy.weekly_cap) ||
          accountSpend.monthlySpend.plus(actualShift).gt(activePolicy.monthly_cap)
        ) {
          await settlePartialOnly();
          continue;
        }

        // Re-check account/org spend caps before queuing winner raise.
        const capCurrency = await capCurrencyProblem(ctx, { launch: winnerLaunch, account: foundAccount.account });
        const capProblems = capCurrency === null ? await manageCapsProblems(ctx, { launch: winnerLaunch, account: foundAccount.account }, winnerToText, winnerHeld.endOn) : [{ problem: capCurrency }];
        if (capProblems.length > 0) {
          await settlePartialOnly();
          continue;
        }

        // Phase 2: Queue winner budget_raise <= live preserved loser savings via DB-guarded helper.
        const winnerChangeId = await queueAutopilotManageChange(ctx, {
          actionId: action.id,
          launchId: winnerLaunch.id,
          adAccountId: action.ad_account_id,
          legalEntityId: action.legal_entity_id,
          kind: 'budget_raise',
          slot: 'ad_set',
          level: winnerAdSet.level,
          objectId: winnerAdSet.externalId,
          fromBudget: winnerFromText,
          toBudget: winnerToText,
        });
        const netDelta = actualShift.minus(loserSavings.livePreservedDailySavings).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
        await ctx.trx
          .updateTable('ludy_ads.ad_autopilot_action')
          .set({
            state: 'pending_raise',
            manage_change_ids: [loserChangeId, winnerChangeId],
            spend_delta: netDelta,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', action.id)
          .execute();
        markOpenRebalanceLaunches(snapshot);
        queuedChangeIds.push(winnerChangeId);
        actionsReconciled++;
        continue;
      }

      if (action.state === 'pending_raise' && action.action_kind === 'auto_rebalance') {
        const snapshot = (action.metrics_snapshot ?? {}) as Record<string, unknown>;
        const loserChangeId = changeIds[0];
        const winnerChangeId = changeIds[1];
        if (!loserChangeId || !winnerChangeId) {
          markOpenRebalanceLaunches(snapshot);
          continue;
        }
        const winnerChange = await ctx.trx
          .selectFrom('ludy_ads.ad_manage_change')
          .select([
            'state',
            sql<string | null>`from_budget::text`.as('from_budget'),
            sql<string | null>`to_budget::text`.as('to_budget'),
          ])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', winnerChangeId)
          .executeTakeFirst();
        if (!winnerChange || winnerChange.state === 'queued' || winnerChange.state === 'unclear') {
          markOpenRebalanceLaunches(snapshot);
          continue;
        }

        if (winnerChange.state === 'applied') {
          let reconciledSpendDelta: string | null = null;
          if (winnerChange.from_budget !== null && winnerChange.to_budget !== null) {
            const appliedRaise = Decimal.max(new Decimal(0), new Decimal(winnerChange.to_budget).minus(winnerChange.from_budget));
            const loserChange = await ctx.trx
              .selectFrom('ludy_ads.ad_manage_change')
              .select([
                'launch_id',
                'seq',
                sql<string | null>`from_budget::text`.as('from_budget'),
                sql<string | null>`to_budget::text`.as('to_budget'),
              ])
              .where('org_id', '=', ctx.orgId)
              .where('id', '=', loserChangeId)
              .executeTakeFirst();
            if (loserChange?.from_budget != null && loserChange?.to_budget != null) {
              const loserLaunch = await launchSelect(ctx).where('id', '=', loserChange.launch_id).executeTakeFirst();
              let livePreserved = Decimal.max(new Decimal(0), new Decimal(loserChange.from_budget).minus(loserChange.to_budget));
              if (loserLaunch) {
                const loserChanges = await changesOf(ctx, loserLaunch.id);
                const savings = computeLivePreservedLoserSavings({
                  loserLedger: { dailyBudget: loserLaunch.daily_budget, endOn: loserLaunch.end_text },
                  loserChanges,
                  loserChangeSeq: Number(loserChange.seq),
                  loserFromBudget: loserChange.from_budget,
                  loserToBudget: loserChange.to_budget,
                  winnerEndOn: loserLaunch.end_text,
                  today: loserLaunch.end_text,
                });
                livePreserved = savings.livePreservedDailySavings;
              }
              reconciledSpendDelta = Decimal.min(new Decimal(0), appliedRaise.minus(livePreserved))
                .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
                .toFixed(2);
            }
          }
          await ctx.trx
            .updateTable('ludy_ads.ad_autopilot_action')
            .set({
              state: 'applied',
              ...(reconciledSpendDelta !== null ? { spend_delta: reconciledSpendDelta } : {}),
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', action.id)
            .execute();
          actionsReconciled++;
        } else {
          const loserChange = await ctx.trx
            .selectFrom('ludy_ads.ad_manage_change')
            .select([
              sql<string | null>`from_budget::text`.as('from_budget'),
              sql<string | null>`to_budget::text`.as('to_budget'),
            ])
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', loserChangeId)
            .executeTakeFirst();
          const confirmedLowered =
            loserChange?.from_budget != null && loserChange?.to_budget != null
              ? new Decimal(loserChange.from_budget).minus(loserChange.to_budget)
              : new Decimal(0);
          await ctx.trx
            .updateTable('ludy_ads.ad_autopilot_action')
            .set({
              state: 'partial_lower_only',
              spend_delta: confirmedLowered.neg().toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', action.id)
            .execute();
          actionsReconciled++;
        }
      }
      }
    }

    for (const notice of appliedPauseNotices.values()) {
      ctx.emit('ads.autopilot.notified', {
        adAccountId: notice.adAccountId,
        noticeKind: 'paused',
        reasonCode: notice.reasonCode,
        day: notice.day,
        legalEntityId: notice.legalEntityId,
      });
    }

    // Step 3: Evaluate active standing policies when org switches allow autonomous operation.
    // Paginate via keyset cursor on ap.id so orgs with >50 active policies are never truncated.
    const notifiedEscalations = new Set<string>();
    if (setting.write_enabled && !setting.launches_blocked) {
      let lastPolicyId: string | null = null;
      for (;;) {
        let policyQ = ctx.trx
          .selectFrom('ludy_ads.ad_autopilot_policy as ap')
          .innerJoin('ludy_ads.ad_account as a', (j) => j.onRef('a.org_id', '=', 'ap.org_id').onRef('a.id', '=', 'ap.ad_account_id'))
          .select([
            'ap.id',
            'ap.ad_account_id',
            'ap.legal_entity_id',
            'ap.currency',
            'ap.result_kind',
            'ap.policy_hash',
            'ap.proposal_id',
            sql<string>`ap.weekly_cap::text`.as('weekly_cap'),
            sql<string>`ap.monthly_cap::text`.as('monthly_cap'),
            sql<string | null>`ap.target_cpa::text`.as('target_cpa'),
            sql<string | null>`ap.target_roas::text`.as('target_roas'),
            sql<string>`ap.max_zero_result_spend::text`.as('max_zero_result_spend'),
            'ap.auto_pause_enabled',
            'ap.auto_rebalance_enabled',
            sql<string>`ap.max_shift_pct::text`.as('max_shift_pct'),
            sql<string | null>`pg_catalog.to_char(ap.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`.as('expires_at'),
            'a.time_zone',
            sql<string | null>`a.synced_through::text`.as('synced_through'),
          ])
          .where('ap.org_id', '=', ctx.orgId)
          .where('ap.status', '=', 'active')
          .where(sql<boolean>`ludy_ads.autopilot_standing_now(ap.id)`);
        if (filterAccountId) policyQ = policyQ.where('ap.ad_account_id', '=', filterAccountId);
        if (lastPolicyId !== null) policyQ = policyQ.where('ap.id', '>', lastPolicyId);
        const policies = await policyQ.orderBy('ap.id', 'asc').limit(POLICY_PAGE_SIZE).execute();
        if (policies.length === 0) break;
        lastPolicyId = policies[policies.length - 1]!.id;

        for (const policy of policies) {
          policiesEvaluated++;
          const today = todayIn(policy.time_zone ?? 'Asia/Ho_Chi_Minh', ctx.now);
          const minFreshDay = addDays(today, -1);
          // Never make autonomous budget/stop-loss decisions on stale or unsynced account figures.
          if (!policy.synced_through || policy.synced_through < minFreshDay) continue;
          const fromDay = addDays(today, -(input.windowDays - 1));

          const { rows: campaignSpendRows } = await sql<{
            external_object_id: string;
            day: string;
            spend: string;
            results: string;
            impressions: string;
            clicks: string;
            reach: string;
          }>`
            SELECT external_object_id,
                   day::text AS day,
                   COALESCE(SUM(spend), 0)::text AS spend,
                   COALESCE(SUM(
                     CASE
                       WHEN (results ->> ${policy.result_kind}::text) ~ '^[0-9]+([.][0-9]+)?$' THEN (results ->> ${policy.result_kind}::text)::numeric
                       ELSE 0
                     END
                   ), 0)::text AS results,
                   COALESCE(SUM(impressions), 0)::text AS impressions,
                   COALESCE(SUM(clicks), 0)::text AS clicks,
                   COALESCE(SUM(reach), 0)::text AS reach
            FROM ludy_ads.ad_spend_day
            WHERE org_id = ${ctx.orgId}::uuid
              AND ad_account_id = ${policy.ad_account_id}::uuid
              AND level = 'campaign'
              AND day >= ${fromDay}::date
              AND day <= ${today}::date
            GROUP BY external_object_id, day`.execute(ctx.trx);
          const spendDaysByCampaign = new Map<string, typeof campaignSpendRows>();
          for (const r of campaignSpendRows) {
            const list = spendDaysByCampaign.get(r.external_object_id);
            if (list) list.push(r);
            else spendDaysByCampaign.set(r.external_object_id, [r]);
          }

          // Authoritative account-level spend for weekly/monthly caps (per-day GREATEST(account, campaign)).
          // When authoritative level='account' rows are missing, fail closed on rebalance so Uy never
          // initiates a budget shift assuming zero account spend.
          const accountSpend = await loadAuthoritativeAccountSpend(ctx, policy.ad_account_id, policy.legal_entity_id, today);

          const metrics: AutopilotLaunchMetric[] = [];
          const launchObjectsById = new Map<string, { campaign: { externalId: string; level: 'campaign' | 'ad_set'; name: string }; adSet: { externalId: string; level: 'campaign' | 'ad_set'; name: string } }>();

          // Page through all live launches using keyset pagination on id so accounts with >50 historical launches
          // never starve active campaigns, and exclude launches whose held end date (including extensions) is before today.
          let lastLaunchId: string | null = null;
          for (;;) {
            let pageQ = launchSelect(ctx)
              .where('ad_account_id', '=', policy.ad_account_id)
              .where('state', '=', 'live');
            if (lastLaunchId !== null) pageQ = pageQ.where('id', '>', lastLaunchId);
            const page = await pageQ.orderBy('id', 'asc').limit(LAUNCH_PAGE_SIZE).execute();
            if (page.length === 0) break;
            lastLaunchId = page[page.length - 1]!.id;

            const launchIds = page.map((l) => l.id);
            const [objectsByLaunch, changesByLaunch, resumedRowsResult] = await Promise.all([
              objectsOfMany(ctx, launchIds),
              changesOfMany(ctx, launchIds),
              sql<{ launch_id: string; resumed_on: string }>`
                SELECT launch_id, MAX(settled_on)::text AS resumed_on
                FROM ludy_ads.ad_manage_change
                WHERE org_id = ${ctx.orgId}::uuid
                  AND launch_id = ANY(${launchIds}::uuid[])
                  AND slot = 'campaign'
                  AND kind = 'resume'
                  AND state = 'applied'
                  AND settled_on IS NOT NULL
                GROUP BY launch_id`.execute(ctx.trx),
            ]);
            const resumedOnByLaunch = new Map(resumedRowsResult.rows.map((r) => [r.launch_id, r.resumed_on]));

            for (const launch of page) {
              const objs = objectsByLaunch.get(launch.id) ?? [];
              const campaignObj = objs.find((o) => o.slot === 'campaign');
              const adSetObj = objs.find((o) => o.slot === 'ad_set');
              if (
                !campaignObj ||
                !adSetObj ||
                (campaignObj.level !== 'campaign' && campaignObj.level !== 'ad_set') ||
                (adSetObj.level !== 'campaign' && adSetObj.level !== 'ad_set')
              ) {
                continue;
              }
              const changes = changesByLaunch.get(launch.id) ?? [];
              const held = heldValues({ dailyBudget: launch.daily_budget, endOn: launch.end_text }, changes);
              if (held.endOn < today) continue;

              const campStatus = objectStatusOf('campaign', changes);
              const adSetStatus = objectStatusOf('ad_set', changes);
              const delivering = isLaunchDelivering(objs, changes);
              const effectiveStatus: 'active' | 'paused' | 'archived' = delivering
                ? 'active'
                : campStatus.status === 'archived' || adSetStatus.status === 'archived'
                  ? 'archived'
                  : 'paused';
              // When an owner explicitly approved resuming a paused campaign, count only spend/results strictly after
              // that resume's settled_on date so pre-resume spend does not undo the human approval on the next sweep.
              const resumedOn = resumedOnByLaunch.get(launch.id) ?? null;
              let spendTotal = new Decimal(0);
              let resultsTotal = new Decimal(0);
              let impressionsTotal = 0;
              let clicksTotal = 0;
              // Daily ad_spend_day.reach is unique per day, never across days: compute exact per-day frequency
              // (peak daily frequency and sustained >= 2.0/day count) instead of summing daily reach.
              let maxDailyReach = 0;
              let peakDailyFreq: Decimal | null = null;
              let highFreqDays = 0;
              for (const row of spendDaysByCampaign.get(campaignObj.externalId) ?? []) {
                if (resumedOn !== null && row.day <= resumedOn) continue;
                const dayImpressions = Number(row.impressions);
                const dayClicks = Number(row.clicks);
                const dayReach = Number(row.reach);
                spendTotal = spendTotal.plus(row.spend);
                resultsTotal = resultsTotal.plus(row.results);
                impressionsTotal += dayImpressions;
                clicksTotal += dayClicks;
                if (dayReach > maxDailyReach) maxDailyReach = dayReach;
                if (dayReach > 0 && dayImpressions > 0) {
                  const dayFreq = new Decimal(dayImpressions).div(dayReach);
                  if (peakDailyFreq === null || dayFreq.gt(peakDailyFreq)) peakDailyFreq = dayFreq;
                  if (dayFreq.gte(2)) highFreqDays++;
                }
              }
              launchObjectsById.set(launch.id, {
                campaign: { externalId: campaignObj.externalId, level: campaignObj.level, name: campaignObj.name },
                adSet: { externalId: adSetObj.externalId, level: adSetObj.level, name: adSetObj.name },
              });
              metrics.push({
                launchId: launch.id,
                campaignObjectId: campaignObj.externalId,
                adSetObjectId: adSetObj.externalId,
                campaignName: campaignObj.name,
                dailyBudget: held.dailyBudget,
                spend: spendTotal.toFixed(),
                results: resultsTotal.toFixed(),
                revenue: null,
                impressions: impressionsTotal,
                clicks: clicksTotal,
                reach: maxDailyReach,
                peakDailyFrequency: peakDailyFreq?.toFixed(2) ?? null,
                highFreqDays,
                campaignStatus: effectiveStatus,
                hasOpenPauseChange: campStatus.pending !== null,
                hasOpenBudgetChange:
                  openRebalanceLaunchIds.has(launch.id.toLowerCase()) ||
                  changes.some((c) => c.state === 'queued' && BUDGET_KINDS.includes(c.kind)) ||
                  unclearOpen(changes, BUDGET_KINDS),
              });
            }

            if (page.length < LAUNCH_PAGE_SIZE) break;
          }
          if (metrics.length === 0) continue;

          const decisions = evaluateAutopilotAccount({
            policy: {
              id: policy.id,
              adAccountId: policy.ad_account_id,
              currency: policy.currency,
              resultKind: policy.result_kind,
              weeklyCap: policy.weekly_cap,
              monthlyCap: policy.monthly_cap,
              targetCpa: policy.target_cpa,
              targetRoas: policy.target_roas,
              maxZeroResultSpend: policy.max_zero_result_spend,
              autoPauseEnabled: policy.auto_pause_enabled,
              autoRebalanceEnabled: policy.auto_rebalance_enabled && accountSpend.hasAuthoritativeAccountRows,
              maxShiftPct: policy.max_shift_pct,
              expiresAt: policy.expires_at,
            },
            windowDay: today,
            weeklySpend: accountSpend.weeklySpend.toFixed(),
            monthlySpend: accountSpend.monthlySpend.toFixed(),
            launches: metrics,
          });

          for (const decision of decisions) {
            const idempotencyKey =
              decision.actionKind === 'auto_pause'
                ? await resolveAutoPauseIdempotencyKey(ctx, decision.idempotencyKey)
                : decision.idempotencyKey;
            if (idempotencyKey === null) continue;

            const initialState: AdsAutopilotActionState =
              decision.actionKind === 'auto_rebalance'
                ? 'pending_lower'
                : decision.actionKind === 'escalate_cap_raise' || decision.actionKind === 'escalate_fatigue'
                  ? 'escalated'
                  : 'queued';
            const initialSpendDelta =
              decision.actionKind === 'auto_rebalance'
                ? new Decimal(decision.shiftAmount).neg().toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2)
                : decision.spendDelta;

            const inserted = await ctx.trx
              .insertInto('ludy_ads.ad_autopilot_action')
              .values({
                org_id: ctx.orgId,
                policy_id: policy.id,
                ad_account_id: policy.ad_account_id,
                legal_entity_id: policy.legal_entity_id,
                idempotency_key: idempotencyKey,
                action_kind: decision.actionKind,
                target_object_ids: decision.targetObjectIds,
                spend_delta: initialSpendDelta,
                reason_code: decision.reasonCode,
                policy_hash: policy.policy_hash,
                policy_proposal_id: policy.proposal_id,
                metrics_snapshot: JSON.stringify(decision.metricsSnapshot),
                manage_change_ids: [],
                state: initialState,
              })
              .onConflict((oc) => oc.columns(['org_id', 'idempotency_key']).doNothing())
              .returning('id')
              .executeTakeFirst();

            if (!inserted) continue;
            actionsCreated++;

            if (initialState === 'escalated') {
              const escKey = `${policy.ad_account_id}:${today}`;
              if (!notifiedEscalations.has(escKey)) {
                notifiedEscalations.add(escKey);
                ctx.emit('ads.autopilot.notified', {
                  adAccountId: policy.ad_account_id,
                  noticeKind: 'escalated',
                  reasonCode: decision.reasonCode,
                  day: today,
                  legalEntityId: policy.legal_entity_id,
                });
              }
            }

            if (decision.actionKind === 'auto_pause') {
              const objs = launchObjectsById.get(decision.launchId);
              if (objs) {
                const changeId = await queueAutopilotManageChange(ctx, {
                  actionId: inserted.id,
                  launchId: decision.launchId,
                  adAccountId: policy.ad_account_id,
                  legalEntityId: policy.legal_entity_id,
                  kind: 'pause',
                  slot: 'campaign',
                  level: objs.campaign.level,
                  objectId: objs.campaign.externalId,
                  fromBudget: null,
                  toBudget: null,
                });
                await ctx.trx
                  .updateTable('ludy_ads.ad_autopilot_action')
                  .set({ manage_change_ids: [changeId] })
                  .where('org_id', '=', ctx.orgId)
                  .where('id', '=', inserted.id)
                  .execute();
                queuedChangeIds.push(changeId);
              }
            } else if (decision.actionKind === 'auto_budget_lower') {
              const objs = launchObjectsById.get(decision.launchId);
              if (objs) {
                const changeId = await queueAutopilotManageChange(ctx, {
                  actionId: inserted.id,
                  launchId: decision.launchId,
                  adAccountId: policy.ad_account_id,
                  legalEntityId: policy.legal_entity_id,
                  kind: 'budget_lower',
                  slot: 'ad_set',
                  level: objs.adSet.level,
                  objectId: objs.adSet.externalId,
                  fromBudget: decision.fromBudget,
                  toBudget: decision.toBudget,
                });
                await ctx.trx
                  .updateTable('ludy_ads.ad_autopilot_action')
                  .set({ manage_change_ids: [changeId] })
                  .where('org_id', '=', ctx.orgId)
                  .where('id', '=', inserted.id)
                  .execute();
                queuedChangeIds.push(changeId);
              }
            } else if (decision.actionKind === 'auto_rebalance') {
              // Phase 1 ONLY: lower loser budget first. Winner raise is queued in Step 2 ONLY after loser is `applied`.
              const loserObjs = launchObjectsById.get(decision.loserLaunchId);
              if (loserObjs) {
                const loserChangeId = await queueAutopilotManageChange(ctx, {
                  actionId: inserted.id,
                  launchId: decision.loserLaunchId,
                  adAccountId: policy.ad_account_id,
                  legalEntityId: policy.legal_entity_id,
                  kind: 'budget_lower',
                  slot: 'ad_set',
                  level: loserObjs.adSet.level,
                  objectId: loserObjs.adSet.externalId,
                  fromBudget: decision.loserFromBudget,
                  toBudget: decision.loserToBudget,
                });
                await ctx.trx
                  .updateTable('ludy_ads.ad_autopilot_action')
                  .set({ manage_change_ids: [loserChangeId] })
                  .where('org_id', '=', ctx.orgId)
                  .where('id', '=', inserted.id)
                  .execute();
                queuedChangeIds.push(loserChangeId);
              }
            }

            noteCandidates.push({
              actionId: inserted.id,
              adAccountId: policy.ad_account_id,
              actionKind: decision.actionKind,
              reasonCode: decision.reasonCode,
              spendDelta: initialSpendDelta,
              currency: policy.currency,
              metricsSnapshot: decision.metricsSnapshot,
            });
          }
        }

        if (policies.length < POLICY_PAGE_SIZE) break;
      }
    }

    ctx.audit({
      policiesExpired,
      policiesEvaluated,
      actionsCreated,
      actionsReconciled,
      queuedCount: queuedChangeIds.length,
    });

    return {
      policiesExpired,
      policiesEvaluated,
      actionsCreated,
      actionsReconciled,
      queuedChangeIds,
      noteCandidates,
    };
  },
});

// Attaches an optional metered Uy Vietnamese commentary note (or escalation proposal link) to an action row.
export const adsAutopilotNoteAttach = defineCommand({
  name: 'ads.autopilot.note_attach',
  input: z.strictObject({
    actionId: zId,
    aiNote: z.string().trim().min(1).max(1000).optional(),
    proposalId: zId.optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'ads.ad_autopilot_action', id: input.actionId }),
  handler: async (ctx, input): Promise<{ attached: boolean }> => {
    requireSystem(ctx);
    const updates: { ai_note?: string; proposal_id?: string } = {};
    if (input.aiNote !== undefined) updates.ai_note = input.aiNote;
    if (input.proposalId !== undefined) updates.proposal_id = input.proposalId.toLowerCase();
    if (Object.keys(updates).length === 0) return { attached: false };
    const updated = await ctx.trx
      .updateTable('ludy_ads.ad_autopilot_action')
      .set(updates)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.actionId.toLowerCase())
      .returning('id')
      .executeTakeFirst();
    return { attached: updated !== undefined };
  },
});

// ---------------------------------------------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------------------------------------------

export const adsAutopilotState = defineQuery({
  name: 'ads.autopilot.state',
  input: z.strictObject({ adAccountId: zId.optional() }),
  access: MANAGERS,
  handler: async (ctx: QueryContext, input): Promise<AdsAutopilotStateView> => {
    const setting = await ctx.trx
      .selectFrom('ludy_ads.ad_org_setting')
      .select(['write_enabled', 'launches_blocked'])
      .where('org_id', '=', ctx.orgId)
      .orderBy('id')
      .limit(1)
      .executeTakeFirst();

    let policyQ = ctx.trx
      .selectFrom('ludy_ads.ad_autopilot_policy as ap')
      .innerJoin('ludy_ads.ad_account as a', (j) => j.onRef('a.org_id', '=', 'ap.org_id').onRef('a.id', '=', 'ap.ad_account_id'))
      .select([
        'ap.id',
        'ap.ad_account_id',
        'a.name as account_name',
        'ap.currency',
        'ap.result_kind',
        sql<string>`ap.weekly_cap::text`.as('weekly_cap'),
        sql<string>`ap.monthly_cap::text`.as('monthly_cap'),
        sql<string | null>`ap.target_cpa::text`.as('target_cpa'),
        sql<string | null>`ap.target_roas::text`.as('target_roas'),
        sql<string>`ap.max_zero_result_spend::text`.as('max_zero_result_spend'),
        'ap.auto_pause_enabled',
        'ap.auto_rebalance_enabled',
        sql<string>`ap.max_shift_pct::text`.as('max_shift_pct'),
        'ap.status',
        sql<boolean>`ludy_ads.autopilot_standing_now(ap.id)`.as('standing'),
        'ap.paused_reason',
        'ap.policy_hash',
        'ap.proposal_id',
        'ap.approved_by',
        'ap.approved_at',
        sql<string | null>`pg_catalog.to_char(ap.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`.as('expires_at'),
        'a.time_zone',
        sql<string | null>`a.synced_through::text`.as('synced_through'),
        'ap.updated_at',
      ])
      .where('ap.org_id', '=', ctx.orgId);
    if (input.adAccountId) policyQ = policyQ.where('ap.ad_account_id', '=', input.adAccountId.toLowerCase());
    const rows = await policyQ.orderBy('ap.updated_at', 'desc').orderBy('ap.id', 'asc').limit(50).execute();

    const now = new Date();
    const policies: AdsAutopilotPolicyView[] = rows.map((r) => {
      const today = todayIn(r.time_zone ?? 'Asia/Ho_Chi_Minh', now);
      const minFreshDay = addDays(today, -1);
      const figuresStale = !r.synced_through || r.synced_through < minFreshDay;
      return {
        id: r.id,
        adAccountId: r.ad_account_id,
        adAccountName: r.account_name,
        currency: r.currency,
        resultKind: r.result_kind,
        weeklyCap: r.weekly_cap,
        monthlyCap: r.monthly_cap,
        targetCpa: r.target_cpa,
        targetRoas: r.target_roas,
        maxZeroResultSpend: r.max_zero_result_spend,
        autoPauseEnabled: r.auto_pause_enabled,
        autoRebalanceEnabled: r.auto_rebalance_enabled,
        maxShiftPct: r.max_shift_pct,
        status: r.status as AdsAutopilotPolicyStatus,
        standing: r.standing === true,
        pausedReason: r.paused_reason as AdsAutopilotPausedReason | null,
        policyHash: r.policy_hash,
        proposalId: r.proposal_id,
        approvedBy: r.approved_by,
        approvedAt: r.approved_at ? new Date(r.approved_at).toISOString() : null,
        expiresAt: r.expires_at,
        syncedThrough: r.synced_through,
        figuresStale,
        updatedAt: new Date(r.updated_at).toISOString(),
      };
    });

    const pendingRows = await ctx.trx
      .selectFrom('ludy_kernel.proposal')
      .select(['id', 'payload', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('status', '=', 'pending')
      .where('kind', '=', ADS_AUTOPILOT_POLICY_ACTIVATE_KIND)
      .orderBy('created_at', 'desc')
      .limit(50)
      .execute();

    const pending = pendingRows.flatMap((p) => {
      const parsed = zAdsAutopilotPolicyActivatePayload.safeParse(p.payload);
      if (!parsed.success) return [];
      if (input.adAccountId && parsed.data.adAccountId !== input.adAccountId.toLowerCase()) return [];
      return [
        {
          proposalId: p.id,
          adAccountId: parsed.data.adAccountId,
          adAccountName: parsed.data.adAccountName,
          currency: parsed.data.currency,
          weeklyCap: parsed.data.weeklyCap,
          monthlyCap: parsed.data.monthlyCap,
          autoPauseEnabled: parsed.data.autoPauseEnabled,
          autoRebalanceEnabled: parsed.data.autoRebalanceEnabled,
          maxShiftPct: parsed.data.maxShiftPct,
          requestedAt: new Date(p.created_at).toISOString(),
        },
      ];
    });

    return {
      policies,
      pending,
      writeEnabled: setting?.write_enabled ?? false,
      launchesBlocked: setting?.launches_blocked ?? false,
    };
  },
});

export const adsAutopilotActions = defineQuery({
  name: 'ads.autopilot.actions',
  input: zAdsAutopilotActionsInput,
  access: MANAGERS,
  handler: async (ctx: QueryContext, input): Promise<AdsAutopilotActionView[]> => {
    let q = ctx.trx
      .selectFrom('ludy_ads.ad_autopilot_action as aa')
      .innerJoin('ludy_ads.ad_account as a', (j) => j.onRef('a.org_id', '=', 'aa.org_id').onRef('a.id', '=', 'aa.ad_account_id'))
      .innerJoin('ludy_ads.ad_autopilot_policy as ap', (j) => j.onRef('ap.org_id', '=', 'aa.org_id').onRef('ap.id', '=', 'aa.policy_id'))
      .select([
        'aa.id',
        'aa.policy_id',
        'aa.ad_account_id',
        'a.name as account_name',
        'ap.currency',
        'aa.action_kind',
        'aa.target_object_ids',
        sql<string>`aa.spend_delta::text`.as('spend_delta'),
        'aa.reason_code',
        'aa.metrics_snapshot',
        'aa.manage_change_ids',
        'aa.proposal_id',
        'aa.ai_note',
        'aa.state',
        'aa.created_at',
        'aa.updated_at',
      ])
      .where('aa.org_id', '=', ctx.orgId);
    if (input.adAccountId) q = q.where('aa.ad_account_id', '=', input.adAccountId.toLowerCase());
    const rows = await q.orderBy('aa.created_at', 'desc').orderBy('aa.id', 'desc').limit(input.limit).execute();

    return rows.map((r) => ({
      id: r.id,
      policyId: r.policy_id,
      adAccountId: r.ad_account_id,
      adAccountName: r.account_name,
      actionKind: r.action_kind as AdsAutopilotActionKind,
      targetObjectIds: r.target_object_ids ?? [],
      spendDelta: r.spend_delta,
      currency: r.currency,
      reasonCode: r.reason_code as AdsAutopilotReasonCode,
      metricsSnapshot: (r.metrics_snapshot ?? {}) as Record<string, unknown>,
      manageChangeIds: r.manage_change_ids ?? [],
      proposalId: r.proposal_id,
      aiNote: r.ai_note,
      state: r.state as AdsAutopilotActionState,
      createdAt: new Date(r.created_at).toISOString(),
      updatedAt: new Date(r.updated_at).toISOString(),
    }));
  },
});

export const adsAutopilotDue = defineQuery({
  name: 'ads.autopilot.due',
  input: z.strictObject({}),
  access: 'system',
  handler: async (ctx: QueryContext): Promise<{ activeCount: number; openActionCount: number }> => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới đọc được danh sách này');
    const { rows } = await sql<{ active_count: number; open_action_count: number }>`
      SELECT
        (SELECT COUNT(*)::int FROM ludy_ads.ad_autopilot_policy WHERE org_id = ${ctx.orgId}::uuid AND status = 'active') AS active_count,
        (SELECT COUNT(*)::int FROM ludy_ads.ad_autopilot_action WHERE org_id = ${ctx.orgId}::uuid AND state IN ('queued', 'pending_lower', 'pending_raise')) AS open_action_count`.execute(ctx.trx);
    return {
      activeCount: rows[0]?.active_count ?? 0,
      openActionCount: rows[0]?.open_action_count ?? 0,
    };
  },
});

export const autopilotCommands = [
  adsAutopilotPolicyPropose,
  adsAutopilotPolicyActivate,
  adsAutopilotPolicyPause,
  adsAutopilotPolicyRevoke,
  adsAutopilotRun,
  adsAutopilotNoteAttach,
];

export const autopilotQueries = [
  adsAutopilotState,
  adsAutopilotActions,
  adsAutopilotDue,
];
