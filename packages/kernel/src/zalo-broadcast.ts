// SPDX-License-Identifier: AGPL-3.0-only
// Zalo OA follower broadcast (#8182, owner decision 2026-12-12):
// - Counts-only audience read for Uy (kernel.mcp.zalo_audience, ludy.read, company grant only; zero follower PII).
// - Direct tainted draft creation for Uy (kernel.mcp.zalo_broadcast_draft_save, ludy.social.draft, R1 internal).
// - Owner/admin draft save, MFA-gated per-OA unit cost & monthly VND cap (default 0.00), and 7-day cooldown.
// - Send command (kernel.zalo.broadcast_send, R2 external) checks enabled, cap > 0, spent + cost <= cap, cooldown,
//   and audience > 0 under an org+OA advisory lock + FOR UPDATE; worker re-checks all invariants in
//   kernel.zalo.broadcast_send_begin before any Zalo API call.
// - All money arithmetic uses decimal.js (@ludy/l10n-vn money()) and PostgreSQL NUMERIC(18,2).
// - Audit rows record ONLY IDs, audience counts, and VND decimal strings; never message body or follower PII.
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { Database, MemberRole } from '@ludy/db';
import {
  ZALO_BROADCAST_DEFAULT_COOLDOWN_DAYS,
  ZALO_BROADCAST_DEFAULT_RECENCY_DAYS,
  zId,
  zMcpZaloBroadcastDraftSave,
  zZaloAudienceInput,
  zZaloBroadcastConfigSet,
  zZaloBroadcastDraftSave,
  zZaloBroadcastOptOutAdd,
  zZaloBroadcastOverviewInput,
  zZaloBroadcastSend,
  type ZaloBroadcastConfigView,
  type ZaloBroadcastDraftSaved,
  type ZaloBroadcastItemView,
  type ZaloBroadcastOverview,
  type ZaloBroadcastSent,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  hasFreshMfa,
  type CommandContext,
  type QueryContext,
} from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { acquireAdvisoryXactLock, advisoryLockKey } from './advisory-lock.ts';

const ADMINS: readonly MemberRole[] = ['owner', 'admin'];
const OWNERS: readonly MemberRole[] = ['owner'];
const STAFF: readonly MemberRole[] = ['owner', 'admin', 'member'];
const VN_TIMEZONE = 'Asia/Ho_Chi_Minh';
const ACTIVE_SPEND_STATUSES = ['queued', 'sending', 'sent', 'unknown'] as const;

export const ZALO_BROADCAST_QUEUED_EVENT = 'kernel.zalo.broadcast_queued';

function currentMonthKey(now: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: VN_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(now);
  const year = parts.find((p) => p.type === 'year')?.value ?? String(now.getUTCFullYear());
  const month = parts.find((p) => p.type === 'month')?.value ?? String(now.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

function broadcastLockKey(orgId: string, channelConnectionId: string): string {
  return advisoryLockKey('ludy.zalo_broadcast', orgId.toLowerCase(), channelConnectionId.toLowerCase());
}

function formatVndDecimal(value: ReturnType<typeof money>): string {
  return value.toFixed(2);
}

interface ConfigSnapshot {
  enabled: boolean;
  unitCostVnd: string;
  monthlyCapVnd: string;
  cooldownDays: number;
  defaultRecencyDays: number;
}

const DEFAULT_CONFIG: ConfigSnapshot = {
  enabled: false,
  unitCostVnd: '0.00',
  monthlyCapVnd: '0.00',
  cooldownDays: ZALO_BROADCAST_DEFAULT_COOLDOWN_DAYS,
  defaultRecencyDays: ZALO_BROADCAST_DEFAULT_RECENCY_DAYS,
};

async function readConfig(
  trx: Transaction<Database>,
  orgId: string,
  channelConnectionId: string,
  lock = false,
): Promise<ConfigSnapshot> {
  let query = trx
    .selectFrom('ludy_kernel.zalo_broadcast_config')
    .select(['enabled', 'unit_cost_vnd', 'monthly_cap_vnd', 'cooldown_days', 'default_recency_days'])
    .where('org_id', '=', orgId)
    .where('channel_connection_id', '=', channelConnectionId);
  if (lock) query = query.forUpdate();
  const row = await query.executeTakeFirst();
  if (!row) return { ...DEFAULT_CONFIG };
  return {
    enabled: row.enabled,
    unitCostVnd: formatVndDecimal(money(row.unit_cost_vnd)),
    monthlyCapVnd: formatVndDecimal(money(row.monthly_cap_vnd)),
    cooldownDays: row.cooldown_days,
    defaultRecencyDays: row.default_recency_days,
  };
}

async function requireActiveZaloChannel(
  trx: Transaction<Database>,
  orgId: string,
  channelConnectionId: string,
): Promise<{ id: string; displayName: string; externalAccountId: string }> {
  const row = await trx
    .selectFrom('ludy_kernel.channel_connection')
    .select(['id', 'provider', 'status', 'display_name', 'external_account_id'])
    .where('org_id', '=', orgId)
    .where('id', '=', channelConnectionId)
    .executeTakeFirst();
  if (!row || row.provider !== 'zalo_oa') {
    throw new DomainError('ZALO_OA_NOT_FOUND', 404, 'Không tìm thấy kết nối Zalo OA');
  }
  if (row.status !== 'active') {
    throw new DomainError('ZALO_OA_INACTIVE', 409, 'Kết nối Zalo OA hiện không hoạt động; hãy kết nối lại trước khi gửi');
  }
  return { id: row.id, displayName: row.display_name, externalAccountId: row.external_account_id };
}

async function requireSocialImageFile(
  trx: Transaction<Database>,
  orgId: string,
  mediaFileId: string,
): Promise<{ id: string; filename: string }> {
  const file = await trx
    .selectFrom('ludy_kernel.file')
    .select(['id', 'filename', 'source', 'content_type'])
    .where('org_id', '=', orgId)
    .where('id', '=', mediaFileId)
    .executeTakeFirst();
  if (!file || file.source !== 'social' || !file.content_type.toLowerCase().startsWith('image/')) {
    throw new DomainError('ZALO_BROADCAST_MEDIA_INVALID', 422, 'Ảnh đính kèm phải là ảnh trong thư viện Social của tổ chức');
  }
  return { id: file.id, filename: file.filename };
}

// Pure SQL count of eligible followers for one Zalo OA within `recencyDays`, excluding unfollows, opt-outs, and erased contacts.
// Never returns follower identifiers or names.
async function countEligibleFollowers(
  trx: Transaction<Database>,
  orgId: string,
  channelConnectionId: string,
  recencyDays: number,
): Promise<number> {
  const { rows } = await sql<{ n: string }>`
    SELECT pg_catalog.count(DISTINCT ci.external_user_id)::text AS n
    FROM ludy_kernel.conversation c
    INNER JOIN ludy_kernel.conversation_identity ci
      ON ci.org_id = c.org_id
     AND ci.id = c.identity_id
    WHERE c.org_id = ${orgId}::uuid
      AND c.channel_connection_id = ${channelConnectionId}::uuid
      AND c.kind = 'direct'
      AND ci.provider = 'zalo_oa'
      AND ci.erased_at IS NULL
      AND ci.external_user_id <> ''
      AND COALESCE(c.last_inbound_at, c.last_message_at) >= pg_catalog.now() - pg_catalog.make_interval(days => ${recencyDays})
      AND NOT EXISTS (
        SELECT 1
        FROM ludy_kernel.zalo_broadcast_opt_out o
        WHERE o.org_id = c.org_id
          AND o.channel_connection_id = c.channel_connection_id
          AND o.external_user_id_hash = ludy_kernel.mail_address_hash(
            'zalo_broadcast:' || c.org_id::text || ':' || c.channel_connection_id::text || ':' || ci.external_user_id
          )
      )`.execute(trx);
  return Number(rows[0]?.n ?? 0);
}

async function countOptedOut(
  trx: Transaction<Database>,
  orgId: string,
  channelConnectionId: string,
): Promise<number> {
  const { rows } = await sql<{ n: string }>`
    SELECT pg_catalog.count(*)::text AS n
    FROM ludy_kernel.zalo_broadcast_opt_out
    WHERE org_id = ${orgId}::uuid
      AND channel_connection_id = ${channelConnectionId}::uuid`.execute(trx);
  return Number(rows[0]?.n ?? 0);
}

// Used ONLY by the system worker right before calling Zalo OA API (kernel.zalo.broadcast_send_begin).
async function listEligibleFollowerIds(
  trx: Transaction<Database>,
  orgId: string,
  channelConnectionId: string,
  recencyDays: number,
): Promise<string[]> {
  const { rows } = await sql<{ external_user_id: string }>`
    SELECT DISTINCT ci.external_user_id
    FROM ludy_kernel.conversation c
    INNER JOIN ludy_kernel.conversation_identity ci
      ON ci.org_id = c.org_id
     AND ci.id = c.identity_id
    WHERE c.org_id = ${orgId}::uuid
      AND c.channel_connection_id = ${channelConnectionId}::uuid
      AND c.kind = 'direct'
      AND ci.provider = 'zalo_oa'
      AND ci.erased_at IS NULL
      AND ci.external_user_id <> ''
      AND COALESCE(c.last_inbound_at, c.last_message_at) >= pg_catalog.now() - pg_catalog.make_interval(days => ${recencyDays})
      AND NOT EXISTS (
        SELECT 1
        FROM ludy_kernel.zalo_broadcast_opt_out o
        WHERE o.org_id = c.org_id
          AND o.channel_connection_id = c.channel_connection_id
          AND o.external_user_id_hash = ludy_kernel.mail_address_hash(
            'zalo_broadcast:' || c.org_id::text || ':' || c.channel_connection_id::text || ':' || ci.external_user_id
          )
      )
    ORDER BY ci.external_user_id ASC`.execute(trx);
  return rows.map((r) => r.external_user_id);
}

async function monthlySpentVnd(
  trx: Transaction<Database>,
  orgId: string,
  channelConnectionId: string,
  monthKey: string,
  excludeBroadcastId?: string,
): Promise<ReturnType<typeof money>> {
  const { rows } = await sql<{ total: string }>`
    SELECT COALESCE(pg_catalog.sum(estimated_cost_vnd), 0)::text AS total
    FROM ludy_kernel.zalo_broadcast
    WHERE org_id = ${orgId}::uuid
      AND channel_connection_id = ${channelConnectionId}::uuid
      AND month_key = ${monthKey}
      AND status = ANY(${[...ACTIVE_SPEND_STATUSES]}::text[])
      AND (${excludeBroadcastId ?? null}::uuid IS NULL OR id <> ${excludeBroadcastId ?? null}::uuid)`.execute(trx);
  return money(rows[0]?.total ?? '0');
}

async function lastBroadcastActivityAt(
  trx: Transaction<Database>,
  orgId: string,
  channelConnectionId: string,
  excludeBroadcastId?: string,
): Promise<Date | null> {
  const { rows } = await sql<{ last_at: Date | null }>`
    SELECT pg_catalog.max(COALESCE(sent_at, approved_at, updated_at)) AS last_at
    FROM ludy_kernel.zalo_broadcast
    WHERE org_id = ${orgId}::uuid
      AND channel_connection_id = ${channelConnectionId}::uuid
      AND status = ANY(${[...ACTIVE_SPEND_STATUSES]}::text[])
      AND (${excludeBroadcastId ?? null}::uuid IS NULL OR id <> ${excludeBroadcastId ?? null}::uuid)`.execute(trx);
  return rows[0]?.last_at ?? null;
}

function cooldownInfo(lastSentAt: Date | null, cooldownDays: number, now: Date): { active: boolean; nextAllowedAt: Date | null } {
  if (!lastSentAt) return { active: false, nextAllowedAt: null };
  const next = new Date(lastSentAt.getTime() + cooldownDays * 86_400_000);
  return { active: next.getTime() > now.getTime(), nextAllowedAt: next };
}

interface ZaloBroadcastSendCheck {
  ok: true;
  channelConnectionId: string;
  monthKey: string;
  audienceCount: number;
  unitCostVnd: string;
  estimatedCostVnd: string;
  monthlyCapVnd: string;
  spentThisMonthVnd: string;
}

interface ZaloBroadcastSendRefusal {
  ok: false;
  code:
    | 'ZALO_BROADCAST_NOT_FOUND'
    | 'ZALO_BROADCAST_NOT_DRAFT'
    | 'ZALO_OA_INACTIVE'
    | 'ZALO_BROADCAST_DISABLED'
    | 'ZALO_BROADCAST_CAP_ZERO'
    | 'ZALO_BROADCAST_NO_AUDIENCE'
    | 'ZALO_BROADCAST_CAP_EXCEEDED'
    | 'ZALO_BROADCAST_COOLDOWN';
  status: number;
  message: string;
  detail?: Record<string, unknown>;
}

// Shared deterministic guard evaluated at proposal creation, at approval/send, and again in the worker right before any API call.
async function evaluateZaloBroadcastSendGuard(
  trx: Transaction<Database>,
  orgId: string,
  broadcast: {
    id: string;
    channel_connection_id: string;
    recency_days: number;
  },
  now: Date,
  options: { lockConfig?: boolean; excludeSelf?: boolean } = {},
): Promise<ZaloBroadcastSendCheck | ZaloBroadcastSendRefusal> {
  const channel = await trx
    .selectFrom('ludy_kernel.channel_connection')
    .select(['id', 'status', 'provider'])
    .where('org_id', '=', orgId)
    .where('id', '=', broadcast.channel_connection_id)
    .executeTakeFirst();
  if (!channel || channel.provider !== 'zalo_oa' || channel.status !== 'active') {
    return {
      ok: false,
      code: 'ZALO_OA_INACTIVE',
      status: 409,
      message: 'Kết nối Zalo OA hiện không hoạt động; hãy kết nối lại trước khi gửi tin quảng bá',
    };
  }

  const config = await readConfig(trx, orgId, broadcast.channel_connection_id, options.lockConfig === true);
  if (!config.enabled) {
    return {
      ok: false,
      code: 'ZALO_BROADCAST_DISABLED',
      status: 409,
      message: 'Tin quảng bá Zalo OA đang tắt cho tài khoản này; chủ sở hữu cần bật và đặt hạn mức tháng trước',
    };
  }
  const cap = money(config.monthlyCapVnd);
  if (cap.lessThanOrEqualTo(0)) {
    return {
      ok: false,
      code: 'ZALO_BROADCAST_CAP_ZERO',
      status: 409,
      message: 'Hạn mức chi phí tin quảng bá Zalo OA tháng này đang là 0 VND; chủ sở hữu cần nâng hạn mức trước khi gửi',
    };
  }

  const lastAt = await lastBroadcastActivityAt(
    trx,
    orgId,
    broadcast.channel_connection_id,
    options.excludeSelf ? broadcast.id : undefined,
  );
  const cooldown = cooldownInfo(lastAt, config.cooldownDays, now);
  if (cooldown.active && cooldown.nextAllowedAt) {
    return {
      ok: false,
      code: 'ZALO_BROADCAST_COOLDOWN',
      status: 409,
      message: `Mỗi Zalo OA chỉ gửi tối đa 1 tin quảng bá trong ${config.cooldownDays} ngày`,
      detail: { cooldownDays: config.cooldownDays, nextAllowedAt: cooldown.nextAllowedAt.toISOString() },
    };
  }

  const audienceCount = await countEligibleFollowers(trx, orgId, broadcast.channel_connection_id, broadcast.recency_days);
  if (audienceCount <= 0) {
    return {
      ok: false,
      code: 'ZALO_BROADCAST_NO_AUDIENCE',
      status: 409,
      message: 'Không có người theo dõi Zalo OA nào đủ điều kiện nhận tin trong khoảng thời gian đã chọn',
    };
  }

  const monthKey = currentMonthKey(now);
  const spent = await monthlySpentVnd(
    trx,
    orgId,
    broadcast.channel_connection_id,
    monthKey,
    options.excludeSelf ? broadcast.id : undefined,
  );
  const unit = money(config.unitCostVnd);
  const estimated = unit.times(audienceCount);
  if (spent.plus(estimated).greaterThan(cap)) {
    return {
      ok: false,
      code: 'ZALO_BROADCAST_CAP_EXCEEDED',
      status: 409,
      message: 'Chi phí dự kiến vượt quá hạn mức tin quảng bá Zalo OA của tháng này',
      detail: {
        monthKey,
        audienceCount,
        estimatedCostVnd: formatVndDecimal(estimated),
        spentThisMonthVnd: formatVndDecimal(spent),
        monthlyCapVnd: formatVndDecimal(cap),
      },
    };
  }

  return {
    ok: true,
    channelConnectionId: broadcast.channel_connection_id,
    monthKey,
    audienceCount,
    unitCostVnd: config.unitCostVnd,
    estimatedCostVnd: formatVndDecimal(estimated),
    monthlyCapVnd: config.monthlyCapVnd,
    spentThisMonthVnd: formatVndDecimal(spent),
  };
}

// Preflight helper called by MCP proposal creation (ludy_zalo_broadcast_send) so over-cap / cap=0 / cooldown / empty-audience
// asks fail closed BEFORE creating a pending proposal (#8182).
export async function preflightZaloBroadcastSendProposal(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  broadcastId: string,
  now = new Date(),
): Promise<ZaloBroadcastSendCheck> {
  const row = await ctx.trx
    .selectFrom('ludy_kernel.zalo_broadcast')
    .select(['id', 'channel_connection_id', 'status', 'recency_days'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', broadcastId)
    .executeTakeFirst();
  if (!row) {
    throw new DomainError('ZALO_BROADCAST_NOT_FOUND', 404, 'Không tìm thấy bản nháp tin quảng bá Zalo OA');
  }
  if (row.status !== 'draft') {
    throw new DomainError('ZALO_BROADCAST_NOT_DRAFT', 409, 'Chỉ gửi được bản nháp tin quảng bá chưa phát');
  }
  const check = await evaluateZaloBroadcastSendGuard(ctx.trx, ctx.orgId, row, now);
  if (!check.ok) {
    throw new DomainError(check.code, check.status, check.message, check.detail);
  }
  return check;
}

async function buildAccountSummary(
  trx: Transaction<Database>,
  orgId: string,
  channel: { id: string; display_name: string },
  requestedRecencyDays: number | undefined,
  now: Date,
): Promise<ZaloBroadcastConfigView> {
  const config = await readConfig(trx, orgId, channel.id);
  const monthKey = currentMonthKey(now);
  const spent = await monthlySpentVnd(trx, orgId, channel.id, monthKey);
  const cap = money(config.monthlyCapVnd);
  const remaining = cap.minus(spent).greaterThan(0) ? cap.minus(spent) : money('0');
  const lastSentAt = await lastBroadcastActivityAt(trx, orgId, channel.id);
  const cooldown = cooldownInfo(lastSentAt, config.cooldownDays, now);
  const recency = requestedRecencyDays ?? config.defaultRecencyDays;
  const [eligibleCount, days30, days90, days180, optedOutCount] = await Promise.all([
    countEligibleFollowers(trx, orgId, channel.id, recency),
    countEligibleFollowers(trx, orgId, channel.id, 30),
    countEligibleFollowers(trx, orgId, channel.id, 90),
    countEligibleFollowers(trx, orgId, channel.id, 180),
    countOptedOut(trx, orgId, channel.id),
  ]);
  return {
    channelConnectionId: channel.id,
    displayName: channel.display_name,
    enabled: config.enabled,
    unitCostVnd: config.unitCostVnd,
    monthlyCapVnd: config.monthlyCapVnd,
    spentThisMonthVnd: formatVndDecimal(spent),
    remainingThisMonthVnd: formatVndDecimal(remaining),
    monthKey,
    cooldownDays: config.cooldownDays,
    defaultRecencyDays: config.defaultRecencyDays,
    lastSentAt: lastSentAt ? lastSentAt.toISOString() : null,
    nextAllowedAt: cooldown.nextAllowedAt ? cooldown.nextAllowedAt.toISOString() : null,
    cooldownActive: cooldown.active,
    eligibleCount,
    optedOutCount,
    countsByRecency: {
      days30,
      days90,
      days180,
    },
  };
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

// Counts-only Zalo OA audience read for Uy (ludy_zalo_audience, ludy.read, company grant only).
// Accepts `{}` and returns strictly counts, cap, and cooldown status; never follower names, user IDs, or phone numbers.
const mcpZaloAudience = defineQuery({
  name: 'kernel.mcp.zalo_audience',
  input: zZaloAudienceInput,
  access: ADMINS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'user' || !ctx.actor.mcp || ctx.actor.mcp.kind === 'member') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty mới dùng được truy vấn này');
    }
    let query = ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['id', 'display_name'])
      .where('org_id', '=', ctx.orgId)
      .where('provider', '=', 'zalo_oa')
      .where('status', '=', 'active')
      .orderBy('display_name', 'asc')
      .orderBy('id', 'asc');
    if (input.channelConnectionId) {
      query = query.where('id', '=', input.channelConnectionId);
    }
    const channels = await query.execute();
    const now = new Date();
    const accounts: ZaloBroadcastConfigView[] = [];
    for (const channel of channels) {
      accounts.push(await buildAccountSummary(ctx.trx, ctx.orgId, channel, input.recencyDays, now));
    }
    return {
      recencyDays: input.recencyDays ?? ZALO_BROADCAST_DEFAULT_RECENCY_DAYS,
      accounts,
    };
  },
});

// Owner/admin UI overview: connected Zalo OA accounts (with live counts, cap, cooldown), recent broadcasts, and Social image library options.
const zaloBroadcastOverview = defineQuery({
  name: 'kernel.zalo.broadcast_overview',
  input: zZaloBroadcastOverviewInput,
  access: ADMINS,
  handler: async (ctx, input): Promise<ZaloBroadcastOverview> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới xem được mục tin quảng bá Zalo OA');
    }
    let channelQuery = ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['id', 'display_name'])
      .where('org_id', '=', ctx.orgId)
      .where('provider', '=', 'zalo_oa')
      .where('status', '=', 'active')
      .orderBy('display_name', 'asc')
      .orderBy('id', 'asc');
    if (input.channelConnectionId) {
      channelQuery = channelQuery.where('id', '=', input.channelConnectionId);
    }
    const channels = await channelQuery.execute();
    const now = new Date();
    const accounts: ZaloBroadcastConfigView[] = [];
    for (const channel of channels) {
      accounts.push(await buildAccountSummary(ctx.trx, ctx.orgId, channel, input.recencyDays, now));
    }

    let broadcastQuery = ctx.trx
      .selectFrom('ludy_kernel.zalo_broadcast as b')
      .innerJoin('ludy_kernel.channel_connection as cc', (join) =>
        join.onRef('cc.org_id', '=', 'b.org_id').onRef('cc.id', '=', 'b.channel_connection_id'),
      )
      .leftJoin('ludy_kernel.file as f', (join) => join.onRef('f.org_id', '=', 'b.org_id').onRef('f.id', '=', 'b.media_file_id'))
      .select([
        'b.id',
        'b.channel_connection_id',
        'cc.display_name as channel_display_name',
        'b.status',
        'b.body',
        'b.media_file_id',
        'f.filename as media_filename',
        'b.button_label',
        'b.button_url',
        'b.recency_days',
        'b.audience_count',
        'b.unit_cost_vnd',
        'b.estimated_cost_vnd',
        'b.origin',
        'b.actor_origin',
        'b.tainted',
        'b.revision',
        'b.sent_count',
        'b.failed_count',
        'b.error_code',
        'b.sent_at',
        'b.created_at',
        'b.updated_at',
      ])
      .where('b.org_id', '=', ctx.orgId)
      .orderBy('b.created_at', 'desc')
      .orderBy('b.id', 'desc')
      .limit(50);
    if (input.channelConnectionId) {
      broadcastQuery = broadcastQuery.where('b.channel_connection_id', '=', input.channelConnectionId);
    }
    const rows = await broadcastQuery.execute();
    const broadcasts: ZaloBroadcastItemView[] = rows.map((r) => ({
      id: r.id,
      channelConnectionId: r.channel_connection_id,
      channelDisplayName: r.channel_display_name,
      status: r.status,
      body: r.body,
      mediaFileId: r.media_file_id,
      mediaFilename: r.media_filename ?? null,
      buttonLabel: r.button_label,
      buttonUrl: r.button_url,
      recencyDays: r.recency_days,
      audienceCount: r.audience_count,
      unitCostVnd: formatVndDecimal(money(r.unit_cost_vnd)),
      estimatedCostVnd: formatVndDecimal(money(r.estimated_cost_vnd)),
      origin: r.origin,
      actorOrigin: r.actor_origin,
      tainted: r.tainted,
      revision: r.revision,
      sentCount: r.sent_count,
      failedCount: r.failed_count,
      errorCode: r.error_code,
      sentAt: r.sent_at ? r.sent_at.toISOString() : null,
      createdAt: r.created_at.toISOString(),
      updatedAt: r.updated_at.toISOString(),
    }));

    const files = await ctx.trx
      .selectFrom('ludy_kernel.file')
      .select(['id', 'filename', 'content_type'])
      .where('org_id', '=', ctx.orgId)
      .where('source', '=', 'social')
      .where('content_type', 'like', 'image/%')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(50)
      .execute();

    return {
      accounts,
      broadcasts,
      libraryImages: files.map((f) => ({
        fileId: f.id,
        filename: f.filename,
        contentType: f.content_type,
      })),
    };
  },
});

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

// Owner configures per-OA unit price (VND), monthly cap (default 0.00), cooldown days (default 7), and enabled flag.
// Requires fresh MFA (same guardrail as crm.booking.zns_config_set).
const zaloBroadcastConfigSet = defineCommand({
  name: 'kernel.zalo.broadcast_config_set',
  input: zZaloBroadcastConfigSet,
  risk: 'R2',
  sideEffect: 'internal',
  access: OWNERS,
  target: (input) => ({ type: 'kernel.channel_connection', id: input.channelConnectionId }),
  handler: async (ctx, input): Promise<ZaloBroadcastConfigView> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp || !hasFreshMfa(ctx.actor)) {
      throw new DomainError('STEP_UP_REQUIRED', 403, 'Cần xác thực hai lớp (MFA) trong 5 phút gần nhất để thay đổi hạn mức tin quảng bá Zalo OA');
    }
    const channel = await requireActiveZaloChannel(ctx.trx, ctx.orgId, input.channelConnectionId);
    const unit = money(input.unitCostVnd);
    const cap = money(input.monthlyCapVnd);
    if (unit.lessThan(0) || cap.lessThan(0)) {
      throw new DomainError('VALIDATION', 422, 'Chi phí đơn vị và hạn mức tháng phải không âm');
    }
    if (input.enabled && cap.lessThanOrEqualTo(0)) {
      throw new DomainError('ZALO_BROADCAST_CAP_ZERO', 422, 'Cần đặt hạn mức tháng lớn hơn 0 VND trước khi bật tin quảng bá Zalo OA');
    }
    const cooldownDays = input.cooldownDays ?? ZALO_BROADCAST_DEFAULT_COOLDOWN_DAYS;
    const defaultRecencyDays = input.defaultRecencyDays ?? ZALO_BROADCAST_DEFAULT_RECENCY_DAYS;

    await acquireAdvisoryXactLock(ctx.trx, broadcastLockKey(ctx.orgId, input.channelConnectionId));
    await ctx.trx
      .insertInto('ludy_kernel.zalo_broadcast_config')
      .values({
        org_id: ctx.orgId,
        channel_connection_id: input.channelConnectionId,
        enabled: input.enabled,
        unit_cost_vnd: formatVndDecimal(unit),
        monthly_cap_vnd: formatVndDecimal(cap),
        cooldown_days: cooldownDays,
        default_recency_days: defaultRecencyDays,
        updated_by: ctx.actor.userId,
        updated_at: ctx.now,
      })
      .onConflict((oc) =>
        oc.columns(['org_id', 'channel_connection_id']).doUpdateSet({
          enabled: input.enabled,
          unit_cost_vnd: formatVndDecimal(unit),
          monthly_cap_vnd: formatVndDecimal(cap),
          cooldown_days: cooldownDays,
          default_recency_days: defaultRecencyDays,
          updated_by: ctx.actor.userId,
          updated_at: ctx.now,
        }),
      )
      .execute();

    ctx.audit({
      channel_connection_id: input.channelConnectionId,
      enabled: input.enabled,
      unit_cost_vnd: formatVndDecimal(unit),
      monthly_cap_vnd: formatVndDecimal(cap),
      cooldown_days: cooldownDays,
      default_recency_days: defaultRecencyDays,
    });
    return buildAccountSummary(ctx.trx, ctx.orgId, { id: channel.id, display_name: channel.displayName }, undefined, ctx.now);
  },
});

async function saveDraftRow(
  ctx: CommandContext,
  input: {
    broadcastId?: string | undefined;
    channelConnectionId: string;
    body: string;
    mediaFileId?: string | null | undefined;
    buttonLabel?: string | null | undefined;
    buttonUrl?: string | null | undefined;
    recencyDays?: number | undefined;
  },
  origin: 'human' | 'ai',
  actorOrigin: 'ui' | 'mcp',
): Promise<ZaloBroadcastDraftSaved> {
  if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới lưu được bản nháp');
  await requireActiveZaloChannel(ctx.trx, ctx.orgId, input.channelConnectionId);
  const mediaFileId = input.mediaFileId ?? null;
  if (mediaFileId !== null) {
    await requireSocialImageFile(ctx.trx, ctx.orgId, mediaFileId);
  }
  const config = await readConfig(ctx.trx, ctx.orgId, input.channelConnectionId);
  const recencyDays = input.recencyDays ?? config.defaultRecencyDays;
  const audienceCount = await countEligibleFollowers(ctx.trx, ctx.orgId, input.channelConnectionId, recencyDays);
  const unit = money(config.unitCostVnd);
  const estimated = unit.times(audienceCount);
  const buttonLabel = input.buttonLabel ?? null;
  const buttonUrl = input.buttonUrl ?? null;

  if (input.broadcastId) {
    const existing = await ctx.trx
      .selectFrom('ludy_kernel.zalo_broadcast')
      .select(['id', 'status', 'revision', 'channel_connection_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.broadcastId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw new DomainError('ZALO_BROADCAST_NOT_FOUND', 404, 'Không tìm thấy bản nháp tin quảng bá');
    if (existing.status !== 'draft') {
      throw new DomainError('ZALO_BROADCAST_NOT_DRAFT', 409, 'Chỉ sửa được bản nháp tin quảng bá chưa gửi');
    }
    const nextRevision = existing.revision + 1;
    await ctx.trx
      .updateTable('ludy_kernel.zalo_broadcast')
      .set({
        channel_connection_id: input.channelConnectionId,
        body: input.body,
        media_file_id: mediaFileId,
        button_label: buttonLabel,
        button_url: buttonUrl,
        recency_days: recencyDays,
        audience_count: audienceCount,
        unit_cost_vnd: formatVndDecimal(unit),
        estimated_cost_vnd: formatVndDecimal(estimated),
        revision: nextRevision,
        updated_by: ctx.actor.userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({
      broadcast_id: existing.id,
      channel_connection_id: input.channelConnectionId,
      audience_count: audienceCount,
      estimated_cost_vnd: formatVndDecimal(estimated),
      revision: nextRevision,
      origin,
      actor_origin: actorOrigin,
    });
    return {
      broadcastId: existing.id,
      channelConnectionId: input.channelConnectionId,
      revision: nextRevision,
      recencyDays,
      audienceCount,
      unitCostVnd: formatVndDecimal(unit),
      estimatedCostVnd: formatVndDecimal(estimated),
    };
  }

  const inserted = await ctx.trx
    .insertInto('ludy_kernel.zalo_broadcast')
    .values({
      org_id: ctx.orgId,
      channel_connection_id: input.channelConnectionId,
      status: 'draft',
      body: input.body,
      media_file_id: mediaFileId,
      button_label: buttonLabel,
      button_url: buttonUrl,
      recency_days: recencyDays,
      audience_count: audienceCount,
      unit_cost_vnd: formatVndDecimal(unit),
      estimated_cost_vnd: formatVndDecimal(estimated),
      origin,
      actor_origin: actorOrigin,
      tainted: origin === 'ai',
      revision: 1,
      created_by: ctx.actor.userId,
      updated_by: ctx.actor.userId,
    })
    .returning(['id', 'revision'])
    .executeTakeFirstOrThrow();

  ctx.audit({
    broadcast_id: inserted.id,
    channel_connection_id: input.channelConnectionId,
    audience_count: audienceCount,
    estimated_cost_vnd: formatVndDecimal(estimated),
    revision: inserted.revision,
    origin,
    actor_origin: actorOrigin,
  });
  return {
    broadcastId: inserted.id,
    channelConnectionId: input.channelConnectionId,
    revision: inserted.revision,
    recencyDays,
    audienceCount,
    unitCostVnd: formatVndDecimal(unit),
    estimatedCostVnd: formatVndDecimal(estimated),
  };
}

// Human owner/admin saves a draft broadcast (AI-off experience or editing Uy's draft before sending).
const zaloBroadcastDraftSave = defineCommand({
  name: 'kernel.zalo.broadcast_draft_save',
  input: zZaloBroadcastDraftSave,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  target: (input) => ({ type: 'kernel.channel_connection', id: input.channelConnectionId }),
  handler: async (ctx, input): Promise<ZaloBroadcastDraftSaved> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới lưu được bản nháp qua lệnh này');
    }
    return saveDraftRow(ctx, input, 'human', 'ui');
  },
});

// Direct R1 MCP write for Uy (ludy_zalo_broadcast_draft_save, ludy.social.draft): creates a fresh tainted AI draft only.
// Enforced in DB by ludy_kernel.agent_write_guard() inside mcp_company_draft context (including mcp_social_library_media_ok).
const mcpZaloBroadcastDraftSave = defineCommand({
  name: 'kernel.mcp.zalo_broadcast_draft_save',
  input: zMcpZaloBroadcastDraftSave,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  mcp: { scope: 'ludy.social.draft' },
  target: (input) => ({ type: 'kernel.channel_connection', id: input.channelConnectionId }),
  handler: async (ctx, input): Promise<ZaloBroadcastDraftSaved> => {
    if (ctx.actor.type !== 'user' || !ctx.actor.mcp || ctx.actor.mcp.kind === 'member') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty mới dùng được lệnh này');
    }
    return saveDraftRow(ctx, input, 'ai', 'mcp');
  },
});

// Owner/admin sends an approved or human-written broadcast (R2 external, spends).
// Enforces enabled, monthly cap > 0, spent + cost <= cap, 7-day cooldown, and audience > 0 under org+OA advisory lock + FOR UPDATE.
// Reserves monthly spend immediately on transition draft -> queued and emits kernel.zalo.broadcast_queued (IDs only).
const zaloBroadcastSend = defineCommand({
  name: 'kernel.zalo.broadcast_send',
  input: zZaloBroadcastSend,
  risk: 'R2',
  sideEffect: 'external',
  access: ADMINS,
  target: (input) => ({ type: 'kernel.zalo_broadcast', id: input.broadcastId }),
  handler: async (ctx, input): Promise<ZaloBroadcastSent> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ quản trị viên hoặc chủ sở hữu mới gửi được tin quảng bá Zalo OA');
    }
    const lookup = await ctx.trx
      .selectFrom('ludy_kernel.zalo_broadcast')
      .select(['id', 'channel_connection_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.broadcastId)
      .executeTakeFirst();
    if (!lookup) {
      throw new DomainError('ZALO_BROADCAST_NOT_FOUND', 404, 'Không tìm thấy bản nháp tin quảng bá Zalo OA');
    }

    await acquireAdvisoryXactLock(ctx.trx, broadcastLockKey(ctx.orgId, lookup.channel_connection_id));

    const row = await ctx.trx
      .selectFrom('ludy_kernel.zalo_broadcast')
      .select(['id', 'channel_connection_id', 'status', 'recency_days', 'media_file_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.broadcastId)
      .forUpdate()
      .executeTakeFirst();
    if (!row) {
      throw new DomainError('ZALO_BROADCAST_NOT_FOUND', 404, 'Không tìm thấy bản nháp tin quảng bá Zalo OA');
    }
    if (row.status !== 'draft') {
      throw new DomainError('ZALO_BROADCAST_NOT_DRAFT', 409, 'Bản tin quảng bá này đã được gửi hoặc đang xử lý');
    }
    if (row.media_file_id !== null) {
      await requireSocialImageFile(ctx.trx, ctx.orgId, row.media_file_id);
    }

    const check = await evaluateZaloBroadcastSendGuard(ctx.trx, ctx.orgId, row, ctx.now, { lockConfig: true });
    if (!check.ok) {
      throw new DomainError(check.code, check.status, check.message, check.detail);
    }

    await ctx.trx
      .updateTable('ludy_kernel.zalo_broadcast')
      .set({
        status: 'queued',
        audience_count: check.audienceCount,
        unit_cost_vnd: check.unitCostVnd,
        estimated_cost_vnd: check.estimatedCostVnd,
        month_key: check.monthKey,
        approved_by: ctx.actor.userId,
        approved_at: ctx.now,
        ...(ctx.proposalId ? { proposal_id: ctx.proposalId } : {}),
        updated_by: ctx.actor.userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    // Audit holds ONLY IDs, audience count, and cost (decimal string VND); never message body or follower PII.
    ctx.audit({
      broadcast_id: row.id,
      channel_connection_id: row.channel_connection_id,
      audience_count: check.audienceCount,
      estimated_cost_vnd: check.estimatedCostVnd,
      month_key: check.monthKey,
    });
    await ctx.emit(ZALO_BROADCAST_QUEUED_EVENT, {
      broadcastId: row.id,
      channelConnectionId: row.channel_connection_id,
    });

    return {
      broadcastId: row.id,
      status: 'queued',
      audienceCount: check.audienceCount,
      estimatedCostVnd: check.estimatedCostVnd,
      monthKey: check.monthKey,
    };
  },
});

interface ZaloBroadcastBeginProceed {
  proceed: true;
  broadcastId: string;
  channelConnectionId: string;
  externalAccountId: string;
  body: string;
  buttonLabel: string | null;
  buttonUrl: string | null;
  mediaFile: {
    id: string;
    storageKey: string;
    generation: string | null;
    sha256: string;
    contentType: string;
  } | null;
  recipientUserIds: string[];
  audienceCount: number;
  estimatedCostVnd: string;
}

export type ZaloBroadcastBeginResult =
  | ZaloBroadcastBeginProceed
  | { proceed: false; reason: string };

// Worker pre-egress command: re-checks enabled, monthly cap, cooldown, and live audience under org+OA lock + FOR UPDATE
// right before calling Zalo OA API. Transitions queued -> sending (or queued -> failed if any invariant no longer holds).
const zaloBroadcastSendBegin = defineCommand({
  name: 'kernel.zalo.broadcast_send_begin',
  input: z.strictObject({ broadcastId: zId }),
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  target: (input) => ({ type: 'kernel.zalo_broadcast', id: input.broadcastId }),
  handler: async (ctx, input): Promise<ZaloBroadcastBeginResult> => {
    const lookup = await ctx.trx
      .selectFrom('ludy_kernel.zalo_broadcast')
      .select(['id', 'channel_connection_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.broadcastId)
      .executeTakeFirst();
    if (!lookup) return { proceed: false, reason: 'NOT_FOUND' };

    await acquireAdvisoryXactLock(ctx.trx, broadcastLockKey(ctx.orgId, lookup.channel_connection_id));

    const row = await ctx.trx
      .selectFrom('ludy_kernel.zalo_broadcast')
      .select([
        'id',
        'channel_connection_id',
        'status',
        'body',
        'media_file_id',
        'button_label',
        'button_url',
        'recency_days',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.broadcastId)
      .forUpdate()
      .executeTakeFirst();
    if (!row || row.status !== 'queued') {
      return { proceed: false, reason: 'NOT_QUEUED' };
    }

    const check = await evaluateZaloBroadcastSendGuard(ctx.trx, ctx.orgId, row, ctx.now, {
      lockConfig: true,
      excludeSelf: true,
    });
    if (!check.ok) {
      await ctx.trx
        .updateTable('ludy_kernel.zalo_broadcast')
        .set({
          status: 'failed',
          error_code: check.code,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.id)
        .execute();
      ctx.audit({
        broadcast_id: row.id,
        channel_connection_id: row.channel_connection_id,
        error_code: check.code,
      });
      return { proceed: false, reason: check.code };
    }

    const recipients = await listEligibleFollowerIds(ctx.trx, ctx.orgId, row.channel_connection_id, row.recency_days);
    if (recipients.length === 0) {
      await ctx.trx
        .updateTable('ludy_kernel.zalo_broadcast')
        .set({
          status: 'failed',
          error_code: 'ZALO_BROADCAST_NO_AUDIENCE',
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.id)
        .execute();
      ctx.audit({
        broadcast_id: row.id,
        channel_connection_id: row.channel_connection_id,
        error_code: 'ZALO_BROADCAST_NO_AUDIENCE',
      });
      return { proceed: false, reason: 'ZALO_BROADCAST_NO_AUDIENCE' };
    }

    const channel = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['external_account_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.channel_connection_id)
      .executeTakeFirst();
    if (!channel) {
      await ctx.trx
        .updateTable('ludy_kernel.zalo_broadcast')
        .set({ status: 'failed', error_code: 'ZALO_OA_INACTIVE', updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.id)
        .execute();
      return { proceed: false, reason: 'ZALO_OA_INACTIVE' };
    }

    let mediaFile: ZaloBroadcastBeginProceed['mediaFile'] = null;
    if (row.media_file_id !== null) {
      const f = await ctx.trx
        .selectFrom('ludy_kernel.file')
        .select(['id', 'storage_key', 'generation', 'sha256', 'content_type'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.media_file_id)
        .where('source', '=', 'social')
        .executeTakeFirst();
      if (!f) {
        await ctx.trx
          .updateTable('ludy_kernel.zalo_broadcast')
          .set({ status: 'failed', error_code: 'ZALO_BROADCAST_MEDIA_INVALID', updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', row.id)
          .execute();
        return { proceed: false, reason: 'ZALO_BROADCAST_MEDIA_INVALID' };
      }
      mediaFile = {
        id: f.id,
        storageKey: f.storage_key,
        generation: f.generation,
        sha256: f.sha256,
        contentType: f.content_type,
      };
    }

    const finalEstimated = formatVndDecimal(money(check.unitCostVnd).times(recipients.length));
    await ctx.trx
      .updateTable('ludy_kernel.zalo_broadcast')
      .set({
        status: 'sending',
        audience_count: recipients.length,
        unit_cost_vnd: check.unitCostVnd,
        estimated_cost_vnd: finalEstimated,
        month_key: check.monthKey,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    ctx.audit({
      broadcast_id: row.id,
      channel_connection_id: row.channel_connection_id,
      audience_count: recipients.length,
      estimated_cost_vnd: finalEstimated,
    });
    return {
      proceed: true,
      broadcastId: row.id,
      channelConnectionId: row.channel_connection_id,
      externalAccountId: channel.external_account_id,
      body: row.body,
      buttonLabel: row.button_label,
      buttonUrl: row.button_url,
      mediaFile,
      recipientUserIds: recipients,
      audienceCount: recipients.length,
      estimatedCostVnd: finalEstimated,
    };
  },
});

// Worker settlement command: records final delivery counts and status after calling Zalo OA API.
const zaloBroadcastSendSettle = defineCommand({
  name: 'kernel.zalo.broadcast_send_settle',
  input: z.strictObject({
    broadcastId: zId,
    status: z.enum(['sent', 'failed', 'unknown']),
    externalBroadcastId: z.string().max(200).nullable().optional(),
    sentCount: z.number().int().min(0),
    failedCount: z.number().int().min(0),
    errorCode: z.string().max(120).nullable().optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.zalo_broadcast', id: input.broadcastId }),
  handler: async (ctx, input): Promise<{ broadcastId: string; status: string }> => {
    const row = await ctx.trx
      .selectFrom('ludy_kernel.zalo_broadcast')
      .select(['id', 'channel_connection_id', 'status', 'estimated_cost_vnd'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.broadcastId)
      .forUpdate()
      .executeTakeFirst();
    if (!row || row.status !== 'sending') {
      return { broadcastId: input.broadcastId, status: row?.status ?? 'missing' };
    }
    await ctx.trx
      .updateTable('ludy_kernel.zalo_broadcast')
      .set({
        status: input.status,
        external_broadcast_id: input.externalBroadcastId ?? null,
        sent_count: input.sentCount,
        failed_count: input.failedCount,
        error_code: input.errorCode ?? null,
        ...(input.status === 'sent' ? { sent_at: ctx.now } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    ctx.audit({
      broadcast_id: row.id,
      channel_connection_id: row.channel_connection_id,
      status: input.status,
      sent_count: input.sentCount,
      failed_count: input.failedCount,
      estimated_cost_vnd: formatVndDecimal(money(row.estimated_cost_vnd)),
      ...(input.errorCode ? { error_code: input.errorCode } : {}),
    });
    return { broadcastId: row.id, status: input.status };
  },
});

// Worker system command recording a Zalo OA follower unfollow or STOP reply opt-out using a keyed hash (no raw user ID stored).
const zaloBroadcastOptOutRecord = defineCommand({
  name: 'kernel.zalo.broadcast_opt_out_record',
  input: z.strictObject({
    channelConnectionId: zId,
    externalUserId: z.string().min(1).max(200),
    reason: z.enum(['unfollow', 'stop_request']),
    identityId: zId.nullable().optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.channel_connection', id: input.channelConnectionId }),
  handler: async (ctx, input): Promise<{ recorded: true }> => {
    const hashInput = `zalo_broadcast:${ctx.orgId}:${input.channelConnectionId}:${input.externalUserId}`;
    await sql`
      INSERT INTO ludy_kernel.zalo_broadcast_opt_out (
        org_id, channel_connection_id, external_user_id_hash, identity_id, reason
      )
      VALUES (
        ${ctx.orgId}::uuid,
        ${input.channelConnectionId}::uuid,
        ludy_kernel.mail_address_hash(${hashInput}),
        ${input.identityId ?? null}::uuid,
        ${input.reason}
      )
      ON CONFLICT (org_id, channel_connection_id, external_user_id_hash) DO NOTHING`.execute(ctx.trx);

    ctx.audit({
      channel_connection_id: input.channelConnectionId,
      reason: input.reason,
    });
    return { recorded: true };
  },
});

// Staff manual opt-out from a Zalo OA conversation thread so that follower never receives broadcasts.
const zaloBroadcastOptOutAdd = defineCommand({
  name: 'kernel.zalo.broadcast_opt_out_add',
  input: zZaloBroadcastOptOutAdd,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF,
  target: (input) => ({ type: 'kernel.conversation', id: input.conversationId }),
  handler: async (ctx, input): Promise<{ optedOut: true }> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên mới ghi nhận yêu cầu ngừng nhận tin quảng bá');
    }
    const row = await ctx.trx
      .selectFrom('ludy_kernel.conversation as c')
      .innerJoin('ludy_kernel.conversation_identity as ci', (join) =>
        join.onRef('ci.org_id', '=', 'c.org_id').onRef('ci.id', '=', 'c.identity_id'),
      )
      .select(['c.channel_connection_id', 'ci.id as identity_id', 'ci.provider', 'ci.external_user_id'])
      .where('c.org_id', '=', ctx.orgId)
      .where('c.id', '=', input.conversationId)
      .executeTakeFirst();
    if (!row || row.provider !== 'zalo_oa' || !row.external_user_id) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy hội thoại Zalo OA');
    }
    const hashInput = `zalo_broadcast:${ctx.orgId}:${row.channel_connection_id}:${row.external_user_id}`;
    await sql`
      INSERT INTO ludy_kernel.zalo_broadcast_opt_out (
        org_id, channel_connection_id, external_user_id_hash, identity_id, reason
      )
      VALUES (
        ${ctx.orgId}::uuid,
        ${row.channel_connection_id}::uuid,
        ludy_kernel.mail_address_hash(${hashInput}),
        ${row.identity_id}::uuid,
        'manual'
      )
      ON CONFLICT (org_id, channel_connection_id, external_user_id_hash) DO NOTHING`.execute(ctx.trx);

    ctx.audit({
      conversation_id: input.conversationId,
      channel_connection_id: row.channel_connection_id,
      reason: 'manual',
    });
    return { optedOut: true };
  },
});

export const zaloBroadcastQueries = [mcpZaloAudience, zaloBroadcastOverview];
export const zaloBroadcastCommands = [
  zaloBroadcastConfigSet,
  zaloBroadcastDraftSave,
  mcpZaloBroadcastDraftSave,
  zaloBroadcastSend,
  zaloBroadcastSendBegin,
  zaloBroadcastSendSettle,
  zaloBroadcastOptOutRecord,
  zaloBroadcastOptOutAdd,
];
