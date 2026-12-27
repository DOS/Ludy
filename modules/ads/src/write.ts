// SPDX-License-Identifier: AGPL-3.0-only
// The switches, the caps and the requests of running ads (ADR-0043, plan docs/plan/ads-write.md sections 3.1, 3.3, 3.6 and 5.1,
// issue #2294, W0a). Nothing here calls an ad platform and nothing spends. Two kinds of command:
// - What opens the way to spend is a proposal (ADR-0043 point 1): the org switch on (ads.write.enable), one account enabled
//   (ads.account.enable_write), a cap set or raised (ads.cap.set) and launches opened again after a block
//   (ads.launches.unblock). Each is asked for through a preparer (R1, owners) that checks the request against the
//   database and builds the proposal, and runs only when approved: R3 `financial`, `access: 'proposal'`, approved by an owner
//   or admin who is not an author of it (P10, with the one-person path), behind a fresh second factor (P11). The database
//   lets the change through for an owner and for the execution of that approved proposal alone (ludy_ads.switch_guard,
//   cap_guard, approved_execution), so no other path writes it.
// - What only stops or reduces spend is direct: ads.write.disable (R2, owner), ads.account.disable_write (R2, owner),
//   ads.pause_all (R2, owner and admin: the kill switch; it blocks launches at once and stops every launch that has started, whose objects at the
//   platform are then paused from the queue, W2-4a) and ads.cap.lower (R2, owner).
// - ads.write.state and ads.proposal.change (queries, owners and admins): the switches, the current caps and the requests
//   waiting in the Inbox, and what one Inbox item of an ads kind changes.
// Module permissions (plan section 5.3) are not defined yet: the commands are the base roles' (owner, admin) until the drafting
// and approving commands of W1 give the permissions something to name.
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  ADS_ACCOUNT_ENABLE_COMMAND,
  ADS_ACCOUNT_ENABLE_KIND,
  ADS_AUTOPILOT_POLICY_ACTIVATE_KIND,
  ADS_CAMPAIGN_LAUNCH_KIND,
  ADS_CAP_SET_COMMAND,
  ADS_CAP_SET_KIND,
  ADS_LAUNCHES_UNBLOCK_COMMAND,
  ADS_BUDGET_RAISE_KIND,
  ADS_LAUNCHES_UNBLOCK_KIND,
  ADS_OBJECT_RESUME_KIND,
  ADS_SCHEDULE_EXTEND_KIND,
  ADS_WRITE_ENABLE_COMMAND,
  ADS_WRITE_ENABLE_KIND,
  zAdsAccountEnablePayload,
  zAdsAutopilotPolicyActivatePayload,
  zAdsBudgetRaisePayload,
  zAdsObjectResumePayload,
  zAdsScheduleExtendPayload,
  zAdsCapLower,
  zAdsCapRequest,
  zAdsCampaignLaunchPayload,
  zAdsCapSetPayload,
  zAdsLaunchesUnblockPayload,
  zAdsWriteEnablePayload,
  zId,
  plainLine,
  ADS_PAGE_NAME_MAX,
  type AdsCapView,
  type AdsChange,
  type AdsWriteState,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { cancelQueuedLaunches, stopStartedLaunches } from './launch-ledger.ts';
import { tokenRevokeViews } from './token-revoke-commands.ts';
import { closeSpendCapableReadConnections, closeWriteConnections } from './write-connection.ts';

const OWNERS: readonly MemberRole[] = ['owner'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];

const notFound = () => new DomainError('ADS_ACCOUNT_NOT_FOUND', 404, 'Không tìm thấy tài khoản quảng cáo này');
export const writeOff = () => new DomainError('ADS_WRITE_OFF', 409, 'Chủ sở hữu chưa bật việc chạy quảng cáo cho tổ chức này');
export const onlyApproved = () => new DomainError('FORBIDDEN', 403, 'Lệnh này chỉ chạy qua đề xuất đã duyệt');

export interface Setting {
  id: string;
  write_enabled: boolean;
  launches_blocked: boolean;
}

// The org's row of switches, made on first use and locked for the rest of the command, so two commands' changes queue. The
// database keeps it to one row per org (UNIQUE (org_id)); the advisory lock makes the first use of two commands at once wait for
// each other instead of one of them failing on the key.
export async function lockedSetting(ctx: Pick<CommandContext, 'trx' | 'orgId'>): Promise<Setting> {
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`crove.ads.setting:${ctx.orgId}`}, 0))`.execute(ctx.trx);
  const read = () =>
    ctx.trx.selectFrom('ludy_ads.ad_org_setting').select(['id', 'write_enabled', 'launches_blocked']).where('org_id', '=', ctx.orgId).orderBy('id').limit(1).forUpdate().executeTakeFirst();
  const found = await read();
  if (found) return found;
  await ctx.trx.insertInto('ludy_ads.ad_org_setting').values({ org_id: ctx.orgId }).execute();
  return (await read()) as Setting;
}

// The org's switches as they stand, without making the row or locking it (the preparers only look).
// `updated_at_text` is the moment of the last change of any switch, as text with its microseconds: a request to open launches
// again or enable an account carries it, and the approval refuses when the switches changed since (a stop in between is not undone).
export const currentSetting = (ctx: Pick<CommandContext, 'trx' | 'orgId'>) =>
  ctx.trx
    .selectFrom('ludy_ads.ad_org_setting')
    .select(['write_enabled', 'launches_blocked', sql<string>`updated_at::text`.as('updated_at_text')])
    .where('org_id', '=', ctx.orgId)
    .orderBy('id')
    .limit(1)
    .executeTakeFirst();

// Whether the org's switches are unchanged since `since`, so an approval refuses when an org-level stop happened in between.
export async function settingUnchanged(ctx: Pick<CommandContext, 'trx' | 'orgId'>, settingId: string, since: string): Promise<boolean> {
  const { rows } = await sql<{ same: boolean }>`SELECT (updated_at = ${since}::timestamptz) AS same FROM ludy_ads.ad_org_setting WHERE org_id = ${ctx.orgId}::uuid AND id = ${settingId}::uuid`.execute(ctx.trx);
  return rows[0]?.same === true;
}

// One question at a time: a request is refused while a pending proposal of the same command (and, where the change names a
// target, for the same target: an account, or a cap's scope, account and period) waits in the Inbox.
export async function refuseOpenRequest(ctx: Pick<CommandContext, 'trx' | 'orgId'>, command: string, match: Record<string, string> | null): Promise<void> {
  // The org's lock, held to the end of the request, which inserts the proposal: two identical requests at once queue here, so
  // the second sees the first's.
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`crove.ads.setting:${ctx.orgId}`}, 0))`.execute(ctx.trx);
  let query = ctx.trx.selectFrom('ludy_kernel.proposal').select('id').where('org_id', '=', ctx.orgId).where('command', '=', command).where('status', '=', 'pending');
  if (match) query = query.where(sql<boolean>`payload @> ${JSON.stringify(match)}::jsonb`);
  if (await query.limit(1).executeTakeFirst()) {
    throw new DomainError('ADS_REQUEST_OPEN', 409, 'Đã có một đề xuất giống thế đang chờ duyệt trong Hộp thư');
  }
}

interface CapRow {
  id: string;
  amount: string;
  currency: string;
  // How the new amount compares with this one, decided in the database (money is never compared as a JS number).
  not_above: boolean;
  below: boolean;
  // This cap is the one a request was made against (its `previousId`), when that is given.
  is_previous: boolean;
}

// The cap in force for a scope, account and period (the newest row, whose id the database stamped at insert), and whether the
// amount asked for is not above it.
async function currentCap(
  ctx: Pick<CommandContext, 'trx' | 'orgId'>,
  cap: { scope: 'org' | 'account'; adAccountId?: string | undefined; period: 'daily' | 'monthly'; amount: string },
  previousId: string | null = null,
): Promise<CapRow | undefined> {
  const { rows } = await sql<CapRow>`
    SELECT c.id::text AS id, c.amount::text AS amount, c.currency, (${cap.amount}::numeric <= c.amount) AS not_above, (${cap.amount}::numeric < c.amount) AS below,
           COALESCE(c.id = ${previousId}::uuid, false) AS is_previous
    FROM ludy_ads.ad_spend_cap c
    WHERE c.org_id = ${ctx.orgId}::uuid AND c.scope = ${cap.scope} AND c.period = ${cap.period}
      AND c.ad_account_id IS NOT DISTINCT FROM ${cap.adAccountId ?? null}::uuid
    ORDER BY c.id DESC
    LIMIT 1`.execute(ctx.trx);
  return rows[0];
}

// The account a cap or an enabling names, in the caller's entity scope, and for a cap its currency checked against the cap's.
async function capAccount(ctx: Pick<CommandContext, 'trx' | 'orgId'>, adAccountId: string, currency: string, lock: boolean) {
  let query = ctx.trx.selectFrom('ludy_ads.ad_account').select(['id', 'name', 'currency', 'legal_entity_id']).where('org_id', '=', ctx.orgId).where('id', '=', adAccountId);
  if (lock) query = query.forUpdate();
  const account = await query.executeTakeFirst();
  if (!account) throw notFound();
  // The account's currency is the platform's, read by its first sync: a cap before that would be in a guess.
  if (account.currency === null) throw new DomainError('ADS_CAP_ACCOUNT_UNSYNCED', 422, 'Tài khoản này chưa được cập nhật lần nào nên chưa biết loại tiền; hãy đặt hạn mức sau lần cập nhật đầu');
  if (account.currency !== currency) throw new DomainError('ADS_CAP_CURRENCY', 422, 'Hạn mức của một tài khoản phải tính bằng tiền của tài khoản quảng cáo đó');
  return account;
}

const PERIOD_WORDS = { daily: 'theo ngày', monthly: 'theo tháng' } as const;

// ---------------------------------------------------------------------------------------------------------------
// The preparers: they check a request against the database and build the proposal; they write nothing.
// ---------------------------------------------------------------------------------------------------------------

export const adsWritePrepareEnable = defineCommand({
  name: 'ads.write.prepare_enable',
  input: z.strictObject({}),
  risk: 'R1',
  sideEffect: 'internal',
  // The owner asks (ADR-0043 points 2, 3 and 7a: the switches and the caps are the owner's); an owner or an admin approves.
  access: OWNERS,
  handler: async (ctx) => {
    if ((await currentSetting(ctx))?.write_enabled) throw new DomainError('ADS_WRITE_ALREADY_ON', 409, 'Việc chạy quảng cáo đã được bật cho tổ chức');
    await refuseOpenRequest(ctx, ADS_WRITE_ENABLE_COMMAND, null);
    return { kind: ADS_WRITE_ENABLE_KIND, command: ADS_WRITE_ENABLE_COMMAND, title: 'Bật chạy quảng cáo cho tổ chức', payload: {} };
  },
});

export const adsAccountPrepareEnableWrite = defineCommand({
  name: 'ads.account.prepare_enable_write',
  input: z.strictObject({ adAccountId: zId }),
  risk: 'R1',
  sideEffect: 'internal',
  // The owner asks (ADR-0043 points 2, 3 and 7a: the switches and the caps are the owner's); an owner or an admin approves.
  access: OWNERS,
  target: (input) => ({ type: 'ads.ad_account', id: input.adAccountId }),
  handler: async (ctx, input) => {
    // One spelling of the id in every payload, so open requests are found by it and the database's check matches it.
    const adAccountId = input.adAccountId.toLowerCase();
    const account = await ctx.trx.selectFrom('ludy_ads.ad_account').select(['id', 'name', 'write_enabled', 'legal_entity_id']).where('org_id', '=', ctx.orgId).where('id', '=', adAccountId).executeTakeFirst();
    if (!account) throw notFound();
    if (!(await currentSetting(ctx))?.write_enabled) throw writeOff();
    if (account.write_enabled) throw new DomainError('ADS_ACCOUNT_ALREADY_ON', 409, 'Tài khoản này đã được phép chạy quảng cáo');
    await refuseOpenRequest(ctx, ADS_ACCOUNT_ENABLE_COMMAND, { adAccountId });
    // Read under the org lock taken by refuseOpenRequest so a concurrent stop cannot slip in before the proposal is stored.
    const setting = await currentSetting(ctx);
    if (!setting?.write_enabled) throw writeOff();
    return {
      kind: ADS_ACCOUNT_ENABLE_KIND,
      command: ADS_ACCOUNT_ENABLE_COMMAND,
      title: `Cho phép chạy quảng cáo trên tài khoản ${account.name}`.slice(0, 300),
      payload: { adAccountId, adAccountName: account.name.slice(0, 200), settingUpdatedAt: setting.updated_at_text },
      // The proposal belongs to the account's legal entity (#1538).
      legalEntityId: account.legal_entity_id,
    };
  },
});

export const adsCapPrepareSet = defineCommand({
  name: 'ads.cap.prepare_set',
  input: zAdsCapRequest,
  risk: 'R1',
  sideEffect: 'internal',
  // The owner asks (ADR-0043 points 2, 3 and 7a: the switches and the caps are the owner's); an owner or an admin approves.
  access: OWNERS,
  target: (input) => (input.adAccountId ? { type: 'ads.ad_account', id: input.adAccountId } : null),
  handler: async (ctx, input) => {
    const adAccountId = input.adAccountId?.toLowerCase();
    let accountName: string | undefined;
    let legalEntityId: string | undefined;
    if (input.scope === 'account') {
      const account = await capAccount(ctx, adAccountId as string, input.currency, false);
      accountName = account.name.slice(0, 200);
      legalEntityId = account.legal_entity_id;
    }
    // The org's lock first (refuseOpenRequest takes it), then the cap in force: a lowering that commits between the two would
    // leave this request with a stale `previous`, which the approval refuses.
    await refuseOpenRequest(ctx, ADS_CAP_SET_COMMAND, { scope: input.scope, period: input.period, ...(adAccountId ? { adAccountId } : {}) });
    const previous = await currentCap(ctx, { ...input, adAccountId });
    // Lowering a cap is the owner's direct command (ads.cap.lower): this proposal sets one or raises one. A cap in another
    // currency than the one in force is a new cap, not a comparison.
    if (previous && previous.currency === input.currency && previous.not_above) {
      throw new DomainError('ADS_CAP_NOT_RAISED', 422, 'Hạn mức này không cao hơn hạn mức đang có; hãy dùng Giảm hạn mức, không cần duyệt');
    }
    const where = input.scope === 'org' ? 'của cả tổ chức' : `của tài khoản ${accountName}`;
    return {
      kind: ADS_CAP_SET_KIND,
      command: ADS_CAP_SET_COMMAND,
      title: `Đặt hạn mức chi tiêu quảng cáo ${PERIOD_WORDS[input.period]} ${where}: ${input.amount} ${input.currency}`.slice(0, 300),
      payload: {
        scope: input.scope,
        ...(adAccountId ? { adAccountId, adAccountName: accountName } : {}),
        period: input.period,
        amount: input.amount,
        currency: input.currency,
        previous: previous?.amount ?? null,
        previousId: previous?.id ?? null,
        previousCurrency: previous?.currency ?? null,
      },
      ...(legalEntityId ? { legalEntityId } : {}),
    };
  },
});

export const adsLaunchesPrepareUnblock = defineCommand({
  name: 'ads.launches.prepare_unblock',
  input: z.strictObject({}),
  risk: 'R1',
  sideEffect: 'internal',
  // The owner asks (ADR-0043 points 2, 3 and 7a: the switches and the caps are the owner's); an owner or an admin approves.
  access: OWNERS,
  handler: async (ctx) => {
    const setting = await currentSetting(ctx);
    if (!setting?.launches_blocked) throw new DomainError('ADS_LAUNCHES_NOT_BLOCKED', 409, 'Các lần chạy quảng cáo hiện không bị chặn');
    await refuseOpenRequest(ctx, ADS_LAUNCHES_UNBLOCK_COMMAND, null);
    return { kind: ADS_LAUNCHES_UNBLOCK_KIND, command: ADS_LAUNCHES_UNBLOCK_COMMAND, title: 'Mở lại việc chạy quảng cáo sau khi bị chặn', payload: { blockedSince: setting.updated_at_text } };
  },
});

// ---------------------------------------------------------------------------------------------------------------
// The commands an approved proposal runs (access 'proposal': only through kernel.proposal.approve, which passes the stored
// payload and acceptFailedChecks, and runs them as the approver in the approving transaction).
// ---------------------------------------------------------------------------------------------------------------

export const adsWriteEnable = defineCommand({
  name: ADS_WRITE_ENABLE_COMMAND,
  input: z.object({ payload: zAdsWriteEnablePayload, acceptFailedChecks: z.boolean().default(false) }),
  risk: 'R3',
  sideEffect: 'financial',
  access: 'proposal',
  proposalKind: ADS_WRITE_ENABLE_KIND,
  handler: async (ctx): Promise<{ writeEnabled: true; changed: boolean }> => {
    if (!ctx.proposalId) throw onlyApproved();
    const setting = await lockedSetting(ctx);
    if (setting.write_enabled) return { writeEnabled: true, changed: false };
    await ctx.trx.updateTable('ludy_ads.ad_org_setting').set({ write_enabled: true }).where('org_id', '=', ctx.orgId).where('id', '=', setting.id).execute();
    ctx.audit({ writeEnabled: true });
    return { writeEnabled: true, changed: true };
  },
});

export const adsAccountEnableWrite = defineCommand({
  name: ADS_ACCOUNT_ENABLE_COMMAND,
  input: z.object({ payload: zAdsAccountEnablePayload, acceptFailedChecks: z.boolean().default(false) }),
  risk: 'R3',
  sideEffect: 'financial',
  access: 'proposal',
  proposalKind: ADS_ACCOUNT_ENABLE_KIND,
  target: (input) => ({ type: 'ads.ad_account', id: input.payload.adAccountId }),
  handler: async (ctx, { payload }): Promise<{ adAccountId: string; writeEnabled: true }> => {
    if (!ctx.proposalId) throw onlyApproved();
    const setting = await lockedSetting(ctx);
    // The switch may have been turned off since it was asked for: an account is enabled only while the org's is on.
    if (!setting.write_enabled) throw writeOff();
    // Fail closed if the proposal predates `settingUpdatedAt` or the org's switches changed since the request was made.
    if (!payload.settingUpdatedAt || !(await settingUnchanged(ctx, setting.id, payload.settingUpdatedAt))) {
      throw new DomainError('ADS_SWITCH_CHANGED', 409, 'Các công tắc chạy quảng cáo của tổ chức đã thay đổi từ lúc đề xuất này được tạo; hãy từ chối đề xuất này và tạo đề xuất mới');
    }
    const account = await ctx.trx.selectFrom('ludy_ads.ad_account').select(['id', 'write_enabled']).where('org_id', '=', ctx.orgId).where('id', '=', payload.adAccountId.toLowerCase()).forUpdate().executeTakeFirst();
    if (!account) throw notFound();
    if (!account.write_enabled) {
      await ctx.trx.updateTable('ludy_ads.ad_account').set({ write_enabled: true, updated_at: ctx.now }).where('org_id', '=', ctx.orgId).where('id', '=', account.id).execute();
    }
    ctx.audit({ adAccountId: account.id, writeEnabled: true });
    return { adAccountId: account.id, writeEnabled: true };
  },
});

export const adsCapSet = defineCommand({
  name: ADS_CAP_SET_COMMAND,
  input: z.object({ payload: zAdsCapSetPayload, acceptFailedChecks: z.boolean().default(false) }),
  risk: 'R3',
  sideEffect: 'financial',
  access: 'proposal',
  proposalKind: ADS_CAP_SET_KIND,
  target: (input) => (input.payload.adAccountId ? { type: 'ads.ad_account', id: input.payload.adAccountId } : null),
  handler: async (ctx, { payload }): Promise<{ capId: string; previous: string | null }> => {
    if (!ctx.proposalId) throw onlyApproved();
    if (ctx.actor.type !== 'user') throw onlyApproved();
    // The org's caps are taken one at a time under the org's lock, so "the latest" is the order they were inserted in.
    await lockedSetting(ctx);
    const adAccountId = payload.adAccountId?.toLowerCase();
    // The account and its currency as they are now: the proposal may be old.
    if (payload.scope === 'account') await capAccount(ctx, adAccountId as string, payload.currency, true);
    const capChanged = () => new DomainError('ADS_CAP_CHANGED', 409, 'Hạn mức đã thay đổi từ lúc đề xuất này được tạo; hãy từ chối đề xuất này và tạo đề xuất mới');
    // Fail closed if the proposal predates `previousId` so a pre-upgrade request cannot match a later cap by amount alone.
    if (payload.previousId === undefined) throw capChanged();
    const previous = await currentCap(ctx, { scope: payload.scope, adAccountId, period: payload.period, amount: payload.amount }, payload.previousId);
    // The cap it was asked against must still be the cap in force: a stop in between (the owner lowered it during an incident,
    // even if a later raise brought the amount back to the same figure) is not undone by an approval of a request made before it.
    const unchanged = previous ? payload.previousId !== null && previous.is_previous && previous.currency === payload.previousCurrency : payload.previousId === null;
    if (!unchanged) throw capChanged();
    const inserted = await ctx.trx
      .insertInto('ludy_ads.ad_spend_cap')
      // The database stamps the id, who set it and when (ludy_ads.cap_guard); set_by is the approver's, the one whose
      // approval this is.
      .values({ org_id: ctx.orgId, scope: payload.scope, ad_account_id: adAccountId ?? null, period: payload.period, amount: payload.amount, currency: payload.currency, set_by: ctx.actor.userId })
      .returning('id')
      .executeTakeFirstOrThrow();
    ctx.audit({ scope: payload.scope, adAccountId: adAccountId ?? null, period: payload.period, amount: payload.amount, currency: payload.currency, previous: previous?.amount ?? null });
    return { capId: inserted.id, previous: previous?.amount ?? null };
  },
});

export const adsLaunchesUnblock = defineCommand({
  name: ADS_LAUNCHES_UNBLOCK_COMMAND,
  input: z.object({ payload: zAdsLaunchesUnblockPayload, acceptFailedChecks: z.boolean().default(false) }),
  risk: 'R3',
  sideEffect: 'financial',
  access: 'proposal',
  proposalKind: ADS_LAUNCHES_UNBLOCK_KIND,
  handler: async (ctx, { payload }): Promise<{ launchesBlocked: false }> => {
    if (!ctx.proposalId) throw onlyApproved();
    const setting = await lockedSetting(ctx);
    if (setting.launches_blocked) {
      // The block it was asked against: a stop since (the owner switched writing off, which blocks again) is not undone by an
      // approval of a request made before it.
      if (!(await settingUnchanged(ctx, setting.id, payload.blockedSince))) {
        throw new DomainError('ADS_BLOCK_CHANGED', 409, 'Các lần chạy quảng cáo đã bị chặn lại từ lúc đề xuất này được tạo; hãy từ chối đề xuất này và tạo đề xuất mới');
      }
      await ctx.trx.updateTable('ludy_ads.ad_org_setting').set({ launches_blocked: false }).where('org_id', '=', ctx.orgId).where('id', '=', setting.id).execute();
    }
    ctx.audit({ launchesBlocked: false });
    return { launchesBlocked: false };
  },
});

// ---------------------------------------------------------------------------------------------------------------
// What only stops or reduces spend: direct.
// ---------------------------------------------------------------------------------------------------------------

const zSharedApp = z.union([
  z.boolean(),
  z.record(z.string().regex(/^[a-z][a-z0-9]{1,30}_ads$/), z.boolean()).refine((r) => Object.keys(r).length <= 16, 'at most 16 providers'),
]);

export const adsWriteDisable = defineCommand({
  name: 'ads.write.disable',
  runsWhenOff: 'turns off the right to change ads, so spend control can still be taken back while the app is off',
  // `sharedApp`: per-provider map (or legacy boolean for Meta) of write providers whose OAuth app is shared with a read/Pages app.
  // False means an app of its own, where no reading token can hold the permission. Left out, the close fails safe for Meta.
  input: z.strictObject({ sharedApp: zSharedApp.optional() }),
  // Closes the path: every account's flag off, launches blocked, and every write connection of the org closed with its sealed token
  // dropped (W0b). The permission at the platform is then removed by the revoke sweep from a sealed copy the database made in this
  // transaction when the credential was dropped (W2-1, ludy_ads.token_hold, seven days at most); where it cannot, the screen tells
  // the owner to remove the app in the platform's settings. A switch-off is never quiet, so it declares an external effect.
  risk: 'R2',
  sideEffect: 'external',
  access: OWNERS,
  handler: async (ctx, input): Promise<{ writeEnabled: false; accountsDisabled: number; connectionsClosed: number; readConnectionsClosed: number }> => {
    const setting = await lockedSetting(ctx);
    // Launches are blocked with it, so nothing queued or launched goes on spending while the owner decides what to do;
    // opening them again is a proposal, on purpose (the stricter way back).
    await ctx.trx.updateTable('ludy_ads.ad_org_setting').set({ write_enabled: false, launches_blocked: true }).where('org_id', '=', ctx.orgId).where('id', '=', setting.id).execute();
    const closed = await ctx.trx.updateTable('ludy_ads.ad_account').set({ write_enabled: false }).where('org_id', '=', ctx.orgId).where('write_enabled', '=', true).returning('id').execute();
    const autopilotPaused = (
      await ctx.trx
        .updateTable('ludy_ads.ad_autopilot_policy')
        .set({ status: 'paused', paused_reason: 'write_disabled' })
        .where('org_id', '=', ctx.orgId)
        .where('status', '=', 'active')
        .returning('id')
        .execute()
    ).length;
    // The launches that have not started are cancelled with it, so their commitments are released and nothing queued can start later (W2-2); the launches that have
    // started are stopped (W2-4a: each keeps its commitment to at least today, never cleared) and their objects at the platform are paused from the queue after the commit,
    // before the permission is revoked: the platform is never called in this transaction, so a platform that is down cannot make the switch-off fail.
    const launchesCancelled = await cancelQueuedLaunches(ctx, 'switch_off');
    const launchesStopped = await stopStartedLaunches(ctx, 'switch_off');
    for (const s of launchesStopped) await ctx.emit('ads.pause.queued', { launchId: s.id, adAccountId: s.adAccountId });
    // No sealed token that can change campaigns stays: each write connection is closed by the kernel's own command (one audit row each).
    const connectionsClosed = await closeWriteConnections(ctx, {});
    // And no reading connection whose token can change campaigns either (W0b-2): by its recorded scopes, and, when the write app is the
    // read or Pages app, every Meta reading connection once running ads was on or the org has made a Meta write connection, since a Meta
    // permission is the person's for the app and a consent at Meta may never have reached Ludy.
    const readConnectionsClosed = await closeSpendCapableReadConnections(ctx, { switchWasOn: setting.write_enabled, ...(input.sharedApp === undefined ? {} : { sharedApp: input.sharedApp }) });
    ctx.audit({ writeEnabled: false, accountsDisabled: closed.length, autopilotPaused, connectionsClosed, readConnectionsClosed, launchesCancelled, launchesStopped: launchesStopped.length, wasEnabled: setting.write_enabled });
    return { writeEnabled: false, accountsDisabled: closed.length, connectionsClosed, readConnectionsClosed };
  },
});

export const adsAccountDisableWrite = defineCommand({
  name: 'ads.account.disable_write',
  runsWhenOff: 'turns off the right to change one ad account, so spend control can still be taken back while the app is off',
  input: z.strictObject({ adAccountId: zId }),
  risk: 'R2',
  sideEffect: 'external',
  access: OWNERS,
  target: (input) => ({ type: 'ads.ad_account', id: input.adAccountId }),
  handler: async (ctx, input): Promise<{ adAccountId: string; writeEnabled: false; connectionsClosed: number }> => {
    const account = await ctx.trx.selectFrom('ludy_ads.ad_account').select(['id', 'write_enabled']).where('org_id', '=', ctx.orgId).where('id', '=', input.adAccountId).forUpdate().executeTakeFirst();
    if (!account) throw notFound();
    if (account.write_enabled) {
      await ctx.trx.updateTable('ludy_ads.ad_account').set({ write_enabled: false, updated_at: ctx.now }).where('org_id', '=', ctx.orgId).where('id', '=', account.id).execute();
    }
    const autopilotPaused = (
      await ctx.trx
        .updateTable('ludy_ads.ad_autopilot_policy')
        .set({ status: 'paused', paused_reason: 'account_disabled' })
        .where('org_id', '=', ctx.orgId)
        .where('ad_account_id', '=', account.id)
        .where('status', '=', 'active')
        .returning('id')
        .execute()
    ).length;
    // This account's write connection goes with its flag: closed, its sealed token dropped (the other accounts keep their own); and the launches of the
    // account that have not started are cancelled (W2-2), their commitments released.
    const connectionsClosed = await closeWriteConnections(ctx, { adAccountId: account.id });
    const launchesCancelled = await cancelQueuedLaunches(ctx, 'account_off', account.id);
    // The account's launches that have started are stopped with it and their objects paused afterwards (W2-4a), as the org's switch-off does.
    const launchesStopped = await stopStartedLaunches(ctx, 'account_off', { adAccountId: account.id });
    for (const s of launchesStopped) await ctx.emit('ads.pause.queued', { launchId: s.id, adAccountId: s.adAccountId });
    ctx.audit({ adAccountId: account.id, writeEnabled: false, autopilotPaused, connectionsClosed, launchesCancelled, launchesStopped: launchesStopped.length });
    return { adAccountId: account.id, writeEnabled: false, connectionsClosed };
  },
});

export const adsPauseAll = defineCommand({
  name: 'ads.pause_all',
  runsWhenOff: 'stops every running ad of the org on the owner\'s word, which an org that lost the app must still be able to do',
  input: z.strictObject({}),
  // The kill switch: it only stops spend, so it needs no proposal and no second factor, and speed is the point.
  risk: 'R2',
  sideEffect: 'external',
  access: MANAGERS,
  handler: async (ctx): Promise<{ launchesBlocked: true; paused: number }> => {
    const setting = await lockedSetting(ctx);
    if (!setting.launches_blocked) {
      await ctx.trx.updateTable('ludy_ads.ad_org_setting').set({ launches_blocked: true }).where('org_id', '=', ctx.orgId).where('id', '=', setting.id).execute();
    }
    // Kill switch immediately pauses every active Uy Autopilot policy in the org (#13209).
    const autopilotPaused = (
      await ctx.trx
        .updateTable('ludy_ads.ad_autopilot_policy')
        .set({ status: 'paused', paused_reason: 'kill_switch' })
        .where('org_id', '=', ctx.orgId)
        .where('status', '=', 'active')
        .returning('id')
        .execute()
    ).length;
    // The launches that have not started are cancelled (W2-2): launches are blocked, and their commitments would otherwise hold the caps with nothing to release
    // them. The launches that have started are stopped, each keeping its commitment to at least today (W2-4a), and everything they made at the platform is paused from
    // the queue after the commit (the pause job's audit row counts the objects paused and lists any the platform refused, with its reason); `paused` is the number of
    // launches whose objects are being paused. A launch stopped by the kill switch never resumes: a new plan is a new draft and a new approval.
    const launchesCancelled = await cancelQueuedLaunches(ctx, 'launches_blocked');
    const launchesStopped = await stopStartedLaunches(ctx, 'launches_blocked');
    for (const s of launchesStopped) await ctx.emit('ads.pause.queued', { launchId: s.id, adAccountId: s.adAccountId });
    ctx.audit({ launchesBlocked: true, paused: launchesStopped.length, launchesCancelled, autopilotPaused });
    return { launchesBlocked: true, paused: launchesStopped.length };
  },
});

export const adsCapLower = defineCommand({
  name: 'ads.cap.lower',
  runsWhenOff: 'lowers a spending cap, which only reduces spend and stays possible while the app is off',
  input: zAdsCapLower,
  // A lower cap only reduces what may be spent, so it needs no proposal and no second factor: the owner's, in the cap's own
  // currency, and only below the cap in force.
  risk: 'R2',
  sideEffect: 'external',
  access: OWNERS,
  target: (input) => (input.adAccountId ? { type: 'ads.ad_account', id: input.adAccountId } : null),
  handler: async (ctx, input): Promise<{ capId: string; previous: string }> => {
    if (ctx.actor.type !== 'user') throw onlyApproved();
    await lockedSetting(ctx);
    const adAccountId = input.adAccountId?.toLowerCase();
    if (input.scope === 'account') {
      const account = await ctx.trx.selectFrom('ludy_ads.ad_account').select('id').where('org_id', '=', ctx.orgId).where('id', '=', adAccountId as string).forUpdate().executeTakeFirst();
      if (!account) throw notFound();
    }
    const previous = await currentCap(ctx, { ...input, adAccountId });
    if (!previous) throw new DomainError('ADS_CAP_NOT_SET', 409, 'Chưa có hạn mức để giảm; hãy đề xuất đặt hạn mức trước');
    // Strictly below: a cap that stays or rises is a proposal's to make.
    if (!previous.below) throw new DomainError('ADS_CAP_NOT_LOWER', 422, 'Hạn mức mới phải thấp hơn hạn mức đang có');
    const inserted = await ctx.trx
      .insertInto('ludy_ads.ad_spend_cap')
      .values({ org_id: ctx.orgId, scope: input.scope, ad_account_id: adAccountId ?? null, period: input.period, amount: input.amount, currency: previous.currency, set_by: ctx.actor.userId })
      .returning('id')
      .executeTakeFirstOrThrow();
    ctx.audit({ scope: input.scope, adAccountId: adAccountId ?? null, period: input.period, amount: input.amount, currency: previous.currency, previous: previous.amount, lowered: true });
    return { capId: inserted.id, previous: previous.amount };
  },
});

// ---------------------------------------------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------------------------------------------

// What a proposal of an ads kind changes, from its kind and stored payload; null for any other kind or a payload that does not
// parse (a screen then shows the title alone).
function changeOf(kind: string, raw: unknown): AdsChange | null {
  switch (kind) {
    case ADS_WRITE_ENABLE_KIND:
      return zAdsWriteEnablePayload.safeParse(raw).success ? { change: 'write_enable' } : null;
    case ADS_ACCOUNT_ENABLE_KIND: {
      const p = zAdsAccountEnablePayload.safeParse(raw);
      return p.success ? { change: 'account_enable', adAccountId: p.data.adAccountId, adAccountName: p.data.adAccountName } : null;
    }
    case ADS_CAP_SET_KIND: {
      const p = zAdsCapSetPayload.safeParse(raw);
      if (!p.success) return null;
      return {
        change: 'cap_set',
        scope: p.data.scope,
        adAccountId: p.data.adAccountId ?? null,
        adAccountName: p.data.adAccountName ?? null,
        period: p.data.period,
        amount: p.data.amount,
        currency: p.data.currency,
        previous: p.data.previous,
        previousCurrency: p.data.previousCurrency,
      };
    }
    case ADS_LAUNCHES_UNBLOCK_KIND:
      return zAdsLaunchesUnblockPayload.safeParse(raw).success ? { change: 'launches_unblock' } : null;
    case ADS_CAMPAIGN_LAUNCH_KIND: {
      const p = zAdsCampaignLaunchPayload.safeParse(raw);
      return p.success ? { change: 'campaign_launch', draftId: p.data.draftId, adAccountId: p.data.adAccountId, adAccountName: p.data.adAccountName, amount: p.data.amount, currency: p.data.currency, days: p.data.days, plan: p.data.plan, origin: p.data.origin, aiFields: p.data.aiFields } : null;
    }
    case ADS_OBJECT_RESUME_KIND: {
      const p = zAdsObjectResumePayload.safeParse(raw);
      return p.success
        ? { change: 'object_resume', launchId: p.data.launchId, adAccountId: p.data.adAccountId, adAccountName: p.data.adAccountName, campaignName: p.data.campaignName, slot: p.data.slot, objectName: p.data.objectName, currency: p.data.currency, dailyBudget: p.data.dailyBudget, endOn: p.data.endOn, amount: p.data.amount, previousAmount: p.data.previousAmount }
        : null;
    }
    case ADS_BUDGET_RAISE_KIND: {
      const p = zAdsBudgetRaisePayload.safeParse(raw);
      return p.success
        ? { change: 'budget_raise', launchId: p.data.launchId, adAccountId: p.data.adAccountId, adAccountName: p.data.adAccountName, campaignName: p.data.campaignName, currency: p.data.currency, fromBudget: p.data.fromBudget, toBudget: p.data.toBudget, endOn: p.data.endOn, amount: p.data.amount, previousAmount: p.data.previousAmount }
        : null;
    }
    case ADS_SCHEDULE_EXTEND_KIND: {
      const p = zAdsScheduleExtendPayload.safeParse(raw);
      return p.success
        ? { change: 'schedule_extend', launchId: p.data.launchId, adAccountId: p.data.adAccountId, adAccountName: p.data.adAccountName, campaignName: p.data.campaignName, currency: p.data.currency, dailyBudget: p.data.dailyBudget, fromEndOn: p.data.fromEndOn, toEndOn: p.data.toEndOn, amount: p.data.amount, previousAmount: p.data.previousAmount }
        : null;
    }
    case ADS_AUTOPILOT_POLICY_ACTIVATE_KIND: {
      const p = zAdsAutopilotPolicyActivatePayload.safeParse(raw);
      return p.success
        ? {
            change: 'autopilot_policy',
            adAccountId: p.data.adAccountId,
            adAccountName: p.data.adAccountName,
            currency: p.data.currency,
            resultKind: p.data.resultKind,
            weeklyCap: p.data.weeklyCap,
            monthlyCap: p.data.monthlyCap,
            targetCpa: p.data.targetCpa,
            targetRoas: p.data.targetRoas,
            maxZeroResultSpend: p.data.maxZeroResultSpend,
            autoPauseEnabled: p.data.autoPauseEnabled,
            autoRebalanceEnabled: p.data.autoRebalanceEnabled,
            maxShiftPct: p.data.maxShiftPct,
            expiresAt: p.data.expiresAt,
          }
        : null;
    }
    default:
      return null;
  }
}

// The name of the Facebook Page each plan to launch runs as (#3344), so a card of a Messenger plan says which Page the chat opens with when the org has several.
// Read when the card is read, never stored: only the org's own, active Facebook Page connection gives one (another org's id, a revoked or another kind of
// connection reads as none, and the card keeps its general words). Only the display name leaves this query, cut to one plain line: never a token, the
// platform's id of the Page or its status. The name is the Page's own words: data, never an instruction.
async function withPageNames(ctx: QueryContext, changes: readonly (AdsChange | null)[]): Promise<(AdsChange | null)[]> {
  const ids = [...new Set(changes.flatMap((c) => (c?.change === 'campaign_launch' && c.plan.pageConnectionId ? [c.plan.pageConnectionId.toLowerCase()] : [])))];
  if (ids.length === 0) return changes.map((c) => (c?.change === 'campaign_launch' ? { ...c, pageName: null } : c));
  const rows = await ctx.trx
    .selectFrom('ludy_kernel.channel_connection')
    .select(['id', 'display_name'])
    .where('org_id', '=', ctx.orgId)
    .where('id', 'in', ids)
    .where('provider', '=', 'facebook_page')
    .where('status', '=', 'active')
    .execute();
  const names = new Map(rows.map((r) => [r.id.toLowerCase(), plainLine(r.display_name, ADS_PAGE_NAME_MAX)]));
  return changes.map((c) => {
    if (c?.change !== 'campaign_launch') return c;
    const name = c.plan.pageConnectionId ? names.get(c.plan.pageConnectionId.toLowerCase()) : undefined;
    return { ...c, pageName: name ? name : null };
  });
}

const ADS_KINDS = [ADS_WRITE_ENABLE_KIND, ADS_ACCOUNT_ENABLE_KIND, ADS_CAP_SET_KIND, ADS_LAUNCHES_UNBLOCK_KIND, ADS_CAMPAIGN_LAUNCH_KIND, ADS_OBJECT_RESUME_KIND, ADS_BUDGET_RAISE_KIND, ADS_SCHEDULE_EXTEND_KIND, ADS_AUTOPILOT_POLICY_ACTIVATE_KIND];

// What one Inbox item of an ads kind changes (the approval card shows it). Another org's id and a kind that is not an ads one
// read as nothing.
export const adsProposalChange = defineQuery({
  name: 'ads.proposal.change',
  input: z.strictObject({ id: zId }),
  access: MANAGERS,
  handler: async (ctx, input) => {
    const row = await ctx.trx.selectFrom('ludy_kernel.proposal').select(['kind', 'payload']).where('org_id', '=', ctx.orgId).where('id', '=', input.id).executeTakeFirst();
    const [change] = await withPageNames(ctx, [row ? changeOf(row.kind, row.payload) : null]);
    // The provider of a plan's ad account, for the kernel to say whether this deployment can launch on it (#3675); the app never sees it.
    const account = change?.change === 'campaign_launch' ? await ctx.trx.selectFrom('ludy_ads.ad_account').select('provider').where('org_id', '=', ctx.orgId).where('id', '=', change.adAccountId).executeTakeFirst() : undefined;
    return { change: change ?? null, provider: account?.provider ?? null };
  },
});

// The switches, the current cap of each scope, account and period (the latest row), and the requests waiting for approval,
// without the caps of an account the caller does not read (its row is hidden by the entity policy).
export const adsWriteState = defineQuery({
  name: 'ads.write.state',
  input: z.object({}),
  access: MANAGERS,
  handler: async (ctx: QueryContext): Promise<AdsWriteState> => {
    const setting = await ctx.trx.selectFrom('ludy_ads.ad_org_setting').select(['write_enabled', 'launches_blocked', 'updated_at']).where('org_id', '=', ctx.orgId).orderBy('id').limit(1).executeTakeFirst();
    // The latest of each is the newest id, which the database stamps at insert (ludy_ads.cap_guard).
    const { rows } = await sql<{ scope: 'org' | 'account'; ad_account_id: string | null; period: 'daily' | 'monthly'; amount: string; currency: string; set_by: string; set_at: Date }>`
      SELECT DISTINCT ON (c.scope, c.ad_account_id, c.period) c.scope, c.ad_account_id, c.period, c.amount::text AS amount, c.currency, c.set_by, c.set_at
      FROM ludy_ads.ad_spend_cap c
      LEFT JOIN ludy_ads.ad_account a ON a.org_id = c.org_id AND a.id = c.ad_account_id
      WHERE c.org_id = ${ctx.orgId} AND (c.scope = 'org' OR a.id IS NOT NULL)
      ORDER BY c.scope, c.ad_account_id, c.period, c.id DESC`.execute(ctx.trx);
    const caps: AdsCapView[] = rows.map((r) => ({ scope: r.scope, adAccountId: r.ad_account_id, period: r.period, amount: r.amount, currency: r.currency, setBy: r.set_by, setAt: new Date(r.set_at).toISOString() }));
    const waiting = await ctx.trx
      .selectFrom('ludy_kernel.proposal')
      .select(['id', 'kind', 'payload', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('status', '=', 'pending')
      .where('kind', 'in', ADS_KINDS)
      .orderBy('created_at', 'desc')
      // One open request per target keeps this short; 200 is the Inbox's own page.
      .limit(200)
      .execute();
    const parsed = waiting.flatMap((p) => {
      const change = changeOf(p.kind, p.payload);
      return change ? [{ proposalId: p.id, change, requestedAt: new Date(p.created_at).toISOString() }] : [];
    });
    // One read of the Pages for the whole list, not one per request.
    const named = await withPageNames(ctx, parsed.map((p) => p.change));
    const pending = parsed.map((p, i) => ({ ...p, change: named[i] ?? p.change }));
    return {
      writeEnabled: setting?.write_enabled ?? false,
      launchesBlocked: setting?.launches_blocked ?? false,
      updatedAt: setting ? new Date(setting.updated_at).toISOString() : null,
      caps,
      pending,
      tokenRevokes: await tokenRevokeViews(ctx),
    };
  },
});

export const writeCommands = [
  adsWritePrepareEnable,
  adsAccountPrepareEnableWrite,
  adsCapPrepareSet,
  adsLaunchesPrepareUnblock,
  adsWriteEnable,
  adsAccountEnableWrite,
  adsCapSet,
  adsLaunchesUnblock,
  adsWriteDisable,
  adsAccountDisableWrite,
  adsPauseAll,
  adsCapLower,
];
export const writeQueries = [adsWriteState, adsProposalChange];
