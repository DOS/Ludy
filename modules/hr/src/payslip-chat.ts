// SPDX-License-Identifier: AGPL-3.0-only
// Stage 15 (S15-3, #7128): Strictly PDPL-safe link-only payslip publish Telegram chat notifications.
// Enqueues personal deep links (/o/<slug>/hr/my?runId=<runId>) only for active, non-erased pay-run
// employees with an active consented Telegram member_chat_link on an enabled Telegram channel.
// Zero salary amounts, PIT/BHXH figures, bank accounts, or PDF attachments ever enter summary_meta or chat payloads.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  buildHrDeepLinkPath,
  tableWrite,
  validateHrChatSummaryMeta,
  zHrPayslipChatNotifyInput,
  zHrPayslipChatNotifyResult,
  zHrPayslipChatStatusResult,
  type HrPayslipChatNotifyResult,
  type HrPayslipChatStatusResult,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { MANAGERS, userOf } from './employees.ts';
import { hrManifest } from './manifest.ts';
import { runNotFound } from './payroll-run.ts';

const ADMINS: readonly MemberRole[] = ['owner', 'admin'];
const STAFF_MEMBER_ROLES: readonly MemberRole[] = ['owner', 'admin', 'member'];
const PUBLISHED_PAY_RUN_STATUSES = new Set(['approved', 'paid', 'closed']);

interface PayslipChatTarget {
  employeeId: string;
  userId: string;
  channelId: string;
}

export async function loadPayslipChatState(
  trx: QueryContext['trx'],
  orgId: string,
  runId: string,
  lockRun: boolean,
) {
  let runQ = trx
    .selectFrom('ludy_hr.payroll_run')
    .select(['id', 'legal_entity_id', 'month', 'status'])
    .where('org_id', '=', orgId)
    .where('id', '=', runId);
  if (lockRun) {
    runQ = runQ.forShare();
  }
  const payRun = await runQ.executeTakeFirst();
  if (!payRun) throw runNotFound();

  const [eligibleLines, enabledChannels] = await Promise.all([
    trx
      .selectFrom('ludy_hr.payroll_line as l')
      .innerJoin('ludy_hr.payroll_employee as e', (j) =>
        j.onRef('e.org_id', '=', 'l.org_id').onRef('e.id', '=', 'l.employee_id'),
      )
      .select(['l.employee_id', 'e.user_id'])
      .where('l.org_id', '=', orgId)
      .where('l.run_id', '=', payRun.id)
      .where('l.kind', '=', 'pay')
      .where('l.status', '=', 'calculated')
      .where('e.erased_at', 'is', null)
      .where('e.status', '=', 'active')
      .orderBy('l.employee_id', 'asc')
      .execute(),
    trx
      .selectFrom('ludy_hr.chat_channel as c')
      .innerJoin('ludy_kernel.tenant_member as tm', (j) =>
        j.onRef('tm.org_id', '=', 'c.org_id').onRef('tm.user_id', '=', 'c.saved_by'),
      )
      .select(['c.id'])
      .where('c.org_id', '=', orgId)
      .where('c.kind', 'in', ['telegram', 'zalo_oa'])
      .where('c.enabled', '=', true)
      .where('tm.role', 'in', ['owner', 'admin'])
      .execute(),
  ]);

  const enabledChannelIds = enabledChannels.map((c) => c.id);
  const candidateUserIds = [
    ...new Set(eligibleLines.map((l) => l.user_id).filter((id): id is string => id !== null)),
  ];

  const activeMembers =
    candidateUserIds.length > 0
      ? await trx
          .selectFrom('ludy_kernel.tenant_member')
          .select(['user_id'])
          .where('org_id', '=', orgId)
          .where('user_id', 'in', candidateUserIds)
          .where('role', 'in', [...STAFF_MEMBER_ROLES])
          .execute()
      : [];
  const activeStaffUserIds = activeMembers.map((m) => m.user_id);

  const activeLinks =
    enabledChannelIds.length > 0 && activeStaffUserIds.length > 0
      ? await trx
          .selectFrom('ludy_hr.member_chat_link')
          .select(['user_id', 'channel_id'])
          .where('org_id', '=', orgId)
          .where('kind', 'in', ['telegram', 'zalo_oa'])
          .where('revoked_at', 'is', null)
          .where('consent_given_at', 'is not', null)
          .where('channel_id', 'in', enabledChannelIds)
          .where('user_id', 'in', activeStaffUserIds)
          .orderBy('created_at', 'desc')
          .orderBy('id', 'desc')
          .execute()
      : [];

  const linkByUser = new Map<string, string>();
  for (const link of activeLinks) {
    if (!linkByUser.has(link.user_id)) {
      linkByUser.set(link.user_id, link.channel_id);
    }
  }

  const targets: PayslipChatTarget[] = [];
  for (const line of eligibleLines) {
    if (!line.user_id) continue;
    const channelId = linkByUser.get(line.user_id);
    if (!channelId) continue;
    targets.push({
      employeeId: line.employee_id,
      userId: line.user_id,
      channelId,
    });
  }

  return {
    payRun,
    eligibleCount: eligibleLines.length,
    enabledTelegramChannelsCount: enabledChannelIds.length,
    targets,
  };
}

export const payslipChatStatus = defineQuery({
  name: 'hr.payslip.chat_status',
  input: zHrPayslipChatNotifyInput,
  access: MANAGERS,
  target: (input) => ({ type: 'hr.payroll_run', id: input.runId }),
  handler: async (ctx: QueryContext, input): Promise<HrPayslipChatStatusResult> => {
    const state = await loadPayslipChatState(ctx.trx, ctx.orgId, input.runId, false);
    const dedupePrefix = `payslip:${state.payRun.id}:%`;
    const notifiedRow = await ctx.trx
      .selectFrom('ludy_hr.chat_delivery')
      .select(sql<string>`count(*)`.as('n'))
      .where('org_id', '=', ctx.orgId)
      .where('kind', '=', 'payslip_published')
      .where('dedupe_key', 'like', dedupePrefix)
      .where('status', 'in', ['queued', 'sending', 'sent'])
      .executeTakeFirstOrThrow();

    return zHrPayslipChatStatusResult.parse({
      runId: state.payRun.id,
      month: state.payRun.month,
      runStatus: state.payRun.status,
      enabledTelegramChannelsCount: state.enabledTelegramChannelsCount,
      eligibleEmployeesCount: state.eligibleCount,
      optedInCount: state.targets.length,
      notifiedCount: Number(notifiedRow.n),
    });
  },
});

export async function notifyPayslipChatCore(
  ctx: CommandContext,
  runId: string,
): Promise<HrPayslipChatNotifyResult & { legalEntityId: string; optedInCount: number }> {
  userOf(ctx.actor);
  const state = await loadPayslipChatState(ctx.trx, ctx.orgId, runId, true);
  if (!PUBLISHED_PAY_RUN_STATUSES.has(state.payRun.status)) {
    throw new DomainError('HR_RUN_NOT_APPROVED', 409, 'Chỉ gửi thông báo phiếu lương cho bảng lương đã duyệt');
  }

  await sql`
    SELECT pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(${`hr.payslip_chat:${ctx.orgId}:${state.payRun.id}`}, 0)
    )
  `.execute(ctx.trx);

  const tenant = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select(['slug'])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  const deepLinkPath = buildHrDeepLinkPath(tenant?.slug, `/hr/my?runId=${state.payRun.id}`);
  if (!deepLinkPath) {
    throw new DomainError('HR_CHAT_DEEP_LINK_INVALID', 422, 'Đường dẫn thông báo HR không hợp lệ');
  }

  const metaResult = validateHrChatSummaryMeta({
    event: 'payslip_published',
    kind: 'payslip_published',
    period: state.payRun.month,
    status: 'published',
    title: 'Ludy HR: Có thông báo phát hành mới cần xem',
  });
  if (!metaResult.ok) {
    throw new DomainError(metaResult.code, 422, metaResult.message);
  }
  const serializedMeta = JSON.stringify(metaResult.value);

  let queuedCount = 0;
  if (state.targets.length > 0) {
    const inserted = await ctx.trx
      .insertInto('ludy_hr.chat_delivery')
      .values(
        state.targets.map((target) => ({
          org_id: ctx.orgId,
          channel_id: target.channelId,
          recipient_user_id: target.userId,
          kind: 'payslip_published',
          dedupe_key: `payslip:${state.payRun.id}:${target.employeeId}`,
          deep_link_path: deepLinkPath,
          summary_meta: serializedMeta,
          status: 'queued',
        })),
      )
      .onConflict((oc) => oc.constraint('chat_delivery_dedupe_uq').doNothing())
      .returning(['id'])
      .execute();
    queuedCount = inserted.length;
  }
  const deduplicatedCount = state.targets.length - queuedCount;
  const skippedNoOptInCount = Math.max(0, state.eligibleCount - state.targets.length);

  if (state.eligibleCount > 0) {
    await ctx.emit('hr.payslip.published', {
      runId: state.payRun.id,
      legalEntityId: state.payRun.legal_entity_id,
    });
  }

  const parsedNotify = zHrPayslipChatNotifyResult.parse({
    runId: state.payRun.id,
    month: state.payRun.month,
    enabledTelegramChannelsCount: state.enabledTelegramChannelsCount,
    queuedCount,
    deduplicatedCount,
    skippedNoOptInCount,
  });

  return {
    legalEntityId: state.payRun.legal_entity_id,
    optedInCount: state.targets.length,
    ...parsedNotify,
  };
}

export const payslipChatNotify = defineCommand({
  name: 'hr.payslip.chat_notify',
  input: zHrPayslipChatNotifyInput,
  risk: 'R2',
  sideEffect: 'external',
  access: ADMINS,
  permission: 'hr.payroll.run',
  target: (input) => ({ type: 'hr.payroll_run', id: input.runId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'chat_delivery', [
      'channel_id',
      'recipient_user_id',
      'kind',
      'dedupe_key',
      'deep_link_path',
      'summary_meta',
      'status',
    ]),
  ],
  handler: async (ctx: CommandContext, input): Promise<HrPayslipChatNotifyResult> => {
    const out = await notifyPayslipChatCore(ctx, input.runId);
    ctx.audit({
      runId: out.runId,
      legalEntityId: out.legalEntityId,
      enabledTelegramChannelsCount: out.enabledTelegramChannelsCount,
      queuedCount: out.queuedCount,
      deduplicatedCount: out.deduplicatedCount,
      skippedNoOptInCount: out.skippedNoOptInCount,
    });
    return {
      runId: out.runId,
      month: out.month,
      enabledTelegramChannelsCount: out.enabledTelegramChannelsCount,
      queuedCount: out.queuedCount,
      deduplicatedCount: out.deduplicatedCount,
      skippedNoOptInCount: out.skippedNoOptInCount,
    };
  },
});

export const hrPayslipChatCommands = [payslipChatNotify];
export const hrPayslipChatQueries = [payslipChatStatus];
