// In-app notifications for every module (#671): ludy_kernel.notification, one row per member, shown by the bell in the
// org shell. Social keeps its own (#637) until it moves here.
//
// Writing one: notifyMembers(ctx, { kind, users, key, ... }) inside a system command (the module's dispatch of an
// outbox event, a sweep, a reminder such as #676). It keeps only the users who are members now, drops the person who
// acted and those who turned the kind off, writes each member's row once per key (a replayed event or a second sweep
// writes nothing), and prunes the recipients' old rows. It returns how many rows it wrote. kind is '<module>.<kind>'.
//
// The kernel's own kinds come from kernel.notification.dispatch: a proposal waiting for my approval (the eligible
// approvers of its command, P12), a file that failed to read (whoever asked for the reading, else the uploader,
// else, for a mailed file, the owners and admins), a task given or moved to my position (#2588, the target seat's
// holder, or the owners when the task has no seat), and a task a chart or role change moved to someone because its
// holder could no longer read its legal entity (the target seat's holder, else the owners; #1799). Members read their own (kernel.notification.list), mark them read
// and turn kinds off (kernel.notification.mute); a restrictive policy keeps each member to their own rows.
import { sql } from 'kysely';
import { z } from 'zod';
import { ADS_AUTOPILOT_REASON_CODES, DESKTOP_FEED_KINDS, FINANCE_ACCOUNTANT_ROLE_KEYS, TASK_COMMENT_MENTIONS_MAX, isAdProviderId, vyLyDraftTitleForRole, zId, zNotificationKind, type DesktopFeedKind, type DesktopNotificationItem } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type CommandContext } from '@ludy/kernel-runtime';
import { decideApproval, eligibleApprovers } from './approval.ts';
import { mergeRecurringCoAuthors, recurringTemplateEditorIdsForProposals } from './recurring-template-editors.ts';
import { filterReadableMentionUserIds } from './conversations.ts';
import { uploaderEntity } from './extraction.ts';
import { offAppsOf } from './org-apps.ts';
import { PERSONAL_DATA_NOTICE_ITEMS } from './personal-data.ts';
import { REROUTED_EVENT_TASKS } from './task-reroute.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
// The newest notifications a read returns, and the unread count it reports at most.
export const NOTIFICATION_LIST_LIMIT = 30;
export const NOTIFICATION_UNREAD_CAP = 99;
// Read notifications stay this long; unread ones a while longer.
export const NOTIFICATION_READ_KEEP_DAYS = 30;
export const NOTIFICATION_KEEP_DAYS = 90;

export const NOTIFICATION_KIND = /^[a-z]+\.[a-z0-9_]+$/;

// The kernel's kinds.
export const APPROVAL_WAITING = 'kernel.approval_waiting';
export const FILE_UNREADABLE = 'kernel.file_unreadable';
export const TASK_ASSIGNED = 'kernel.task_assigned';
export const TASK_COMMENT_MENTION = 'kernel.task_comment_mention';
export const TASK_REROUTED = 'kernel.task_rerouted';
export const CONVERSATION_NOTE_MENTION = 'kernel.conversation_note_mention';
export const MESSENGER_MENTION = 'messenger.mention';
// An owner's notice before a personal-data erasure (#1678, ADR-0037 section 5): how many of my private notes and
// to-dos mention a person who asked to be erased. Not one a member can turn off: the erasure waits on it.
export const PERSONAL_DATA_NOTICE = 'kernel.personal_data_notice';
// A person who connected an AI app before its Engage reads existed (#4069): the app can now read the Hộp thư, bookings and ads results. Told once, and not one a member can turn off: it is about their own consent.
export const MCP_ENGAGE_READS_NOTICE = 'kernel.mcp_engage_reads';
export const PROJECTS_WEEKLY_STATUS = 'projects.weekly_status';
export const PROJECTS_COMMS_MENTION = 'projects.comms_mention';
export const PROJECTS_COMMS_REPLY = 'projects.comms_reply';
export const PROJECTS_WORK_ORDER_SUBMITTED = 'projects.work_order_submitted';
// An ad platform refused a connection's token, or the member who connected it left (#2219): the account's sync is paused
// until an owner or admin connects it again. Social tells its own channels' owners apart (its dispatch), so this one is
// for the ad platforms' connections only.
export const CHANNEL_EXPIRED = 'kernel.channel_expired';
// Another org switched customer bot chats on for the same Telegram bot token (#3150): the displaced org's owners and
// admins are told without revealing which org took the bot. Not muted by members, so admins always see why chats stopped.
export const TELEGRAM_CHAT_DISPLACED = 'kernel.telegram_chat_displaced';
// The original e-invoice XML attached to a posted invoice differs from the posting or has a signature that is not verified
// (#2335): a warning for the person who uploaded it and the one who approved the posting. The ledger is never touched.
export const ORIGINAL_FLAGGED = 'kernel.original_flagged';

// The org's default coworker (Vy) could not be made at, or ended by, the agent gateway after several tries (#7660): the org's owners and admins are told once, with what failed ('provision' or 'remove') and
// nothing the gateway said. Not one a member can turn off: it is about spend and about the coworker not working. It goes when the sweep succeeds for the org (kernel.coworker.provision.notify).
export const COWORKER_PROVISION_STUCK = 'kernel.coworker_provision_stuck';
// Commercial monthly/storage soft quota ceiling crossed (#12738 Slice 1E, Section 4.4): told once per month per resource
// to the org's owners and admins, never muted.
export const QUOTA_WARNING = 'kernel.quota_warning';
// Uy Autopilot applied a stop-loss / cap auto-pause or raised an escalation (#13256): told once per account, reason,
// and day to owners and admins, never muted, works with AI off and without MCP grants.
export const ADS_AUTOPILOT_PAUSED = 'ads.autopilot_paused';
export const ADS_AUTOPILOT_ESCALATED = 'ads.autopilot_escalated';

export interface NotifyInput {
  // '<module>.<kind>', for example 'finance.bank_attention'.
  kind: string;
  // Who it is for; anyone who is not a member of the org now is left out.
  users: readonly string[];
  // What makes it one notification: each member gets each key once ('proposal:<id>', 'period_closing:2026-09').
  key: string;
  // What it is about, for the link the app opens ('kernel.proposal' and its id).
  subject?: { type: string; id: string } | null;
  // The legal entity it belongs to (#1280): a member limited to other entities never sees it. Default: the org's
  // default entity.
  legalEntityId?: string | null;
  // What the line needs besides its subject: ids, codes, counts, a period; strings only, 2 KB at most. Never a copy of a
  // title, a name or other free text: kernel.notification.list reads the subject's when it shows the notice, so an
  // erasure that redacts it leaves no copy here (#1977).
  detail?: Record<string, string>;
  // The outbox event it comes from.
  eventId?: string | null;
  // The member who acted: never told about their own action.
  actor?: string | null;
  // Sent even to a member who turned the kind off (a notice an action waits on).
  required?: boolean;
  // The notification's time is the database's clock, not the kernel's: an erasure waits 24 hours from it (its notice-told check), and that wait is measured by the database too.
  databaseClock?: boolean;
}

export async function notifyMembers(ctx: CommandContext, input: NotifyInput): Promise<number> {
  if (ctx.actor.type !== 'system') throw new Error('notifyMembers runs in a system command');
  if (!NOTIFICATION_KIND.test(input.kind)) throw new Error(`not a notification kind: ${input.kind}`);
  const wanted = [...new Set(input.users)].filter((u) => u !== input.actor);
  if (wanted.length === 0) return 0;
  // Members now, who have not turned this kind off (unless it is required).
  const { rows } = await sql<{ user_id: string }>`
    SELECT m.user_id FROM ludy_kernel.tenant_member m
    WHERE m.org_id = ${ctx.orgId} AND m.user_id = ANY(${wanted}::uuid[])
      ${input.required === true ? sql`` : sql`AND NOT EXISTS (SELECT 1 FROM ludy_kernel.notification_mute x WHERE x.org_id = m.org_id AND x.user_id = m.user_id AND x.kind = ${input.kind})`}`.execute(ctx.trx);
  if (rows.length === 0) return 0;
  const users = rows.map((r) => r.user_id);
  const inserted = await ctx.trx
    .insertInto('ludy_kernel.notification')
    .values(
      users.map((userId) => ({
        org_id: ctx.orgId,
        user_id: userId,
        kind: input.kind,
        dedupe_key: input.key,
        event_id: input.eventId ?? null,
        subject_type: input.subject?.type ?? null,
        subject_id: input.subject?.id ?? null,
        ...(input.legalEntityId ? { legal_entity_id: input.legalEntityId } : {}),
        detail: JSON.stringify(input.detail ?? {}),
        ...(input.databaseClock ? {} : { created_at: ctx.now }),
      })),
    )
    .onConflict((oc) => oc.columns(['org_id', 'user_id', 'dedupe_key']).doNothing())
    .returning('id')
    .execute();
  // The recipients' old ones go.
  await sql`
    DELETE FROM ludy_kernel.notification
    WHERE org_id = ${ctx.orgId} AND user_id = ANY(${users}::uuid[])
      AND (read_at < ${ctx.now}::timestamptz - make_interval(days => ${NOTIFICATION_READ_KEEP_DAYS}::int)
           OR created_at < ${ctx.now}::timestamptz - make_interval(days => ${NOTIFICATION_KEEP_DAYS}::int))`.execute(ctx.trx);
  return inserted.length;
}

// The org's owners and admins, the members who act on what needs a look.
export async function ownersAndAdmins(ctx: Pick<CommandContext, 'trx' | 'orgId'>): Promise<string[]> {
  const rows = await ctx.trx.selectFrom('ludy_kernel.tenant_member').select('user_id').where('org_id', '=', ctx.orgId).where('role', 'in', ['owner', 'admin']).execute();
  return rows.map((r) => r.user_id);
}

// The org's owners only (#6816): for a notice about a change an admin could also have made, which only the owners are told of.
export async function orgOwners(ctx: Pick<CommandContext, 'trx' | 'orgId'>): Promise<string[]> {
  const rows = await ctx.trx.selectFrom('ludy_kernel.tenant_member').select('user_id').where('org_id', '=', ctx.orgId).where('role', '=', 'owner').execute();
  return rows.map((r) => r.user_id);
}

// The members who keep the books of one legal entity (#6549): who holds an accountant role (FINANCE_ACCOUNTANT_ROLE_KEYS) that covers it, that is an org-wide assignment or one made for
// exactly this entity. With `legalEntityId` null (a notice that belongs to no entity) only the org-wide ones. `finance.viewer` is not in the list. A member whose base role is `viewer` is
// kept only where the system lets a viewer hold the role (role_assignment_check: every permission it grants is grantable_to_viewer, which is finance.accountant and external_accountant),
// so a viewer demoted after being made chief accountant, who holds no permission any more (approval.ts's permissionHolders, #1279), is not told. A member who is also an owner or admin is
// in ownersAndAdmins() as well: the caller tells them once.
export async function financeAccountants(ctx: Pick<CommandContext, 'trx' | 'orgId'>, legalEntityId: string | null): Promise<string[]> {
  const rows = await ctx.trx
    .selectFrom('ludy_kernel.role_assignment as a')
    .innerJoin('ludy_kernel.tenant_member as m', (join) => join.onRef('m.org_id', '=', 'a.org_id').onRef('m.user_id', '=', 'a.user_id'))
    .select('a.user_id')
    .distinct()
    .where('a.org_id', '=', ctx.orgId)
    .where('a.role_key', 'in', [...FINANCE_ACCOUNTANT_ROLE_KEYS])
    .where(
      sql<boolean>`NOT (m.role = 'viewer' AND EXISTS (
        SELECT 1 FROM ludy_kernel.role_permission p
        LEFT JOIN ludy_kernel.permission_catalog c ON c.permission = p.permission
        WHERE p.role_key = a.role_key AND COALESCE(c.grantable_to_viewer, false) = false))`,
    )
    .where((eb) => (legalEntityId === null ? eb('a.legal_entity_id', 'is', null) : eb.or([eb('a.legal_entity_id', 'is', null), eb('a.legal_entity_id', '=', legalEntityId)])))
    .orderBy('a.user_id')
    .execute();
  return rows.map((r) => r.user_id);
}

// An outbox event, read by id: a dispatch never trusts the job's copy.
export async function outboxEvent(ctx: Pick<CommandContext, 'trx' | 'orgId'>, eventId: string) {
  const event = await ctx.trx
    .selectFrom('ludy_kernel.outbox_event')
    .select(['id', 'type', 'payload', 'actor_type', 'actor_id'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', eventId)
    .executeTakeFirst();
  if (!event) return null;
  return { ...event, actor: event.actor_type === 'user' ? event.actor_id : null };
}

// The events kernel.notification.dispatch handles.
export const KERNEL_NOTIFYING_EVENTS = [
  'kernel.proposal.created',
  'kernel.file.read_failed',
  'kernel.task.created',
  'kernel.task.assigned',
  'kernel.task.comment_mentioned',
  'kernel.task.rerouted',
  'kernel.personal_data.notified',
  'kernel.channel.expired',
  'kernel.proposal.original_flagged',
  'kernel.conversation.note_mentioned',
  'kernel.quota.soft_reached',
  'sign.quota.soft_reached',
  'projects.weekly_status.sent',
  'projects.recurring.advanced',
  'projects.comms.message.posted',
  'projects.work_order.submitted',
  'ads.autopilot.notified',
  'messenger.message.mentioned',
] as const;

export const notificationDispatch = defineCommand({
  name: 'kernel.notification.dispatch',
  input: z.object({ eventId: zId }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input) => {
    const event = await outboxEvent(ctx, input.eventId);
    if (!event) return { sent: 0 };
    switch (event.type) {
      case 'kernel.proposal.created': {
        const e = z.object({ proposalId: zId }).safeParse(event.payload);
        if (!e.success) return { sent: 0 };
        const proposal = await ctx.trx
          .selectFrom('ludy_kernel.proposal')
          .select(['id', 'command', 'status', 'legal_entity_id'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', e.data.proposalId)
          .executeTakeFirst();
        // Decided before the worker got to it: nothing waits any more.
        if (proposal?.status !== 'pending') return { sent: 0 };
        const sent = await notifyMembers(ctx, {
          kind: APPROVAL_WAITING,
          users: await eligibleApprovers(ctx.trx, ctx.orgId, proposal.command),
          key: `proposal:${proposal.id}`,
          subject: { type: 'kernel.proposal', id: proposal.id },
          // The proposal's entity (#1538). Its title is read when the notice is shown, never copied (#1977).
          legalEntityId: proposal.legal_entity_id,
          detail: {},
          eventId: event.id,
          actor: event.actor,
        });
        return { sent };
      }
      case 'kernel.file.read_failed': {
        const e = z.object({ fileId: zId, version: z.number().int().positive() }).safeParse(event.payload);
        if (!e.success) return { sent: 0 };
        const file = await ctx.trx
          .selectFrom('ludy_kernel.file as f')
          .leftJoin('ludy_kernel.extraction as x', (join) => join.onRef('x.org_id', '=', 'f.org_id').onRef('x.file_id', '=', 'f.id').on('x.version', '=', e.data.version))
          .select(['f.id', 'f.created_by', 'x.requested_by', 'x.legal_entity_id'])
          .where('f.org_id', '=', ctx.orgId)
          .where('f.id', '=', e.data.fileId)
          .executeTakeFirst();
        if (!file) return { sent: 0 };
        // Whoever asked for this reading, else the uploader; a mailed file has neither, so the owners and admins.
        const asker = file.requested_by ?? file.created_by;
        const sent = await notifyMembers(ctx, {
          kind: FILE_UNREADABLE,
          users: asker ? [asker] : await ownersAndAdmins(ctx),
          key: `file_unreadable:${file.id}:${e.data.version}`,
          subject: { type: 'kernel.file', id: file.id },
          legalEntityId: file.legal_entity_id,
          // The file's name is read when the notice is shown (#1977).
          detail: {},
          eventId: event.id,
        });
        return { sent };
      }
      case 'kernel.task.created':
      case 'kernel.task.assigned':
      case 'projects.recurring.advanced': {
        if (
          event.type === 'projects.recurring.advanced' &&
          (!ctx.installed('projects') || (await offAppsOf(ctx.trx, ctx.orgId)).includes('projects'))
        ) {
          return { sent: 0 };
        }
        const e = z.object({ taskId: zId, positionId: zId.nullable().optional() }).safeParse(event.payload);
        if (!e.success) return { sent: 0 };
        const task = await ctx.trx
          .selectFrom('ludy_kernel.task')
          .select(['id', 'assignee_position_id', 'status', 'legal_entity_id'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', e.data.taskId)
          .executeTakeFirst();
        // Closed or moved again before the worker got to it: that later move tells its own holder.
        if (!task || ['done', 'cancelled'].includes(task.status)) return { sent: 0 };
        if (e.data.positionId !== undefined && task.assignee_position_id !== e.data.positionId) return { sent: 0 };
        const superseded = await sql<{ exists: boolean }>`
          SELECT EXISTS (
            SELECT 1
            FROM ludy_kernel.outbox_event o
            JOIN ludy_kernel.outbox_event cur
              ON cur.org_id = o.org_id AND cur.id = ${event.id}::uuid
            WHERE o.org_id = ${ctx.orgId}::uuid
              AND o.id <> cur.id
              AND o.type = 'kernel.task.assigned'
              AND o.payload ->> 'taskId' = ${task.id}
              AND (o.created_at, o.id) > (cur.created_at, cur.id)
          ) AS exists`.execute(ctx.trx);
        if (superseded.rows[0]?.exists) return { sent: 0 };
        let users: string[];
        if (task.assignee_position_id === null) {
          users = (
            await ctx.trx.selectFrom('ludy_kernel.tenant_member').select('user_id').where('org_id', '=', ctx.orgId).where('role', '=', 'owner').execute()
          ).map((r) => r.user_id);
        } else {
          const seat = await ctx.trx
            .selectFrom('ludy_kernel.position')
            .select('holder_user_id')
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', task.assignee_position_id)
            .executeTakeFirst();
          users = seat?.holder_user_id ? [seat.holder_user_id] : [];
        }
        let sent = 0;
        for (const userId of users) {
          sent += await notifyMembers(ctx, {
            kind: TASK_ASSIGNED,
            users: [userId],
            key: `task_assigned:${task.id}:${event.id}`,
            subject: { type: 'kernel.task', id: task.id },
            // An org-wide task (legal_entity_id IS NULL) uses an entity the recipient reads so notification's le_scope policy shows it.
            legalEntityId: task.legal_entity_id ?? (await uploaderEntity(ctx, userId)),
            // The task's title is read when the notice is shown, never copied (#1977).
            detail: {},
            eventId: event.id,
            actor: event.actor,
          });
        }
        return { sent };
      }
      case 'kernel.task.rerouted': {
        const e = z
          .object({ toPositionId: zId.nullable(), legalEntityId: zId, count: z.number().int().positive(), taskIds: z.array(zId).min(1).max(REROUTED_EVENT_TASKS) })
          .safeParse(event.payload);
        if (!e.success) return { sent: 0 };
        // The moved tasks still waiting where they went: one moved again since tells its own holder, and a closed one
        // waits for nobody.
        const waiting = await ctx.trx
          .selectFrom('ludy_kernel.task')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('id', 'in', e.data.taskIds)
          .where((eb) => (e.data.toPositionId === null ? eb('assignee_position_id', 'is', null) : eb('assignee_position_id', '=', e.data.toPositionId)))
          .where('status', 'not in', ['done', 'cancelled'])
          .orderBy('id')
          .execute();
        const first = waiting[0];
        if (!first) return { sent: 0 };
        const seat = e.data.toPositionId
          ? await ctx.trx.selectFrom('ludy_kernel.position').select('holder_user_id').where('org_id', '=', ctx.orgId).where('id', '=', e.data.toPositionId).executeTakeFirst()
          : undefined;
        const owners = async () =>
          (await ctx.trx.selectFrom('ludy_kernel.tenant_member').select('user_id').where('org_id', '=', ctx.orgId).where('role', '=', 'owner').execute()).map(
            (r) => r.user_id,
          );
        const sent = await notifyMembers(ctx, {
          kind: TASK_REROUTED,
          users: seat?.holder_user_id ? [seat.holder_user_id] : await owners(),
          key: `task_rerouted:${event.id}`,
          // One task opens itself; several open the task list.
          subject: waiting.length === 1 && e.data.count === 1 ? { type: 'kernel.task', id: first.id } : null,
          legalEntityId: e.data.legalEntityId,
          // The event lists the first ids only: when every listed one still waits, so do the rest it counts. One task's
          // title is read when the notice is shown (#1977).
          detail: waiting.length === 1 && e.data.count === 1 ? {} : { count: String(waiting.length === e.data.taskIds.length ? e.data.count : waiting.length) },
          eventId: event.id,
          actor: event.actor,
        });
        return { sent };
      }
      case 'kernel.channel.expired': {
        const e = z.object({ connection_id: zId, provider: z.string().max(32) }).safeParse(event.payload);
        if (!e.success || !isAdProviderId(e.data.provider)) return { sent: 0 };
        // Still expired: a connection connected again since is not waiting for anyone.
        const connection = await ctx.trx
          .selectFrom('ludy_kernel.channel_connection')
          .select('status')
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', e.data.connection_id)
          .executeTakeFirst();
        if (connection?.status !== 'expired') return { sent: 0 };
        const sent = await notifyMembers(ctx, {
          kind: CHANNEL_EXPIRED,
          users: await ownersAndAdmins(ctx),
          key: `channel_expired:${e.data.connection_id}:${event.id}`,
          subject: { type: 'kernel.channel_connection', id: e.data.connection_id },
          // The platform's id only: the account's name is read where the notice opens (the Ads screen).
          detail: { provider: e.data.provider },
          eventId: event.id,
        });
        return { sent };
      }
      case 'kernel.quota.soft_reached':
      case 'sign.quota.soft_reached': {
        const e = z
          .object({
            resource: z.enum(['esign_envelopes', 'outbound_emails', 'storage_bytes']),
            period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
            limit: z.string().regex(/^\d{1,16}$/),
            current: z.string().regex(/^\d{1,16}$/),
          })
          .safeParse(event.payload);
        if (!e.success) return { sent: 0 };
        const sent = await notifyMembers(ctx, {
          kind: QUOTA_WARNING,
          users: await ownersAndAdmins(ctx),
          key: `quota_warning:${e.data.resource}:${e.data.period}`,
          detail: {
            resource: e.data.resource,
            period: e.data.period,
            limit: e.data.limit,
            current: e.data.current,
          },
          eventId: event.id,
          required: true,
        });
        return { sent };
      }
      case 'kernel.proposal.original_flagged': {
        const e = z.object({ proposalId: zId, fileId: zId, differs: z.boolean(), signature: z.enum(['unverified', 'none']) }).safeParse(event.payload);
        if (!e.success) return { sent: 0 };
        const proposal = await ctx.trx
          .selectFrom('ludy_kernel.proposal')
          .select(['id', 'status', 'decided_by', 'legal_entity_id'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', e.data.proposalId)
          .executeTakeFirst();
        const file = await ctx.trx.selectFrom('ludy_kernel.file').select('created_by').where('org_id', '=', ctx.orgId).where('id', '=', e.data.fileId).executeTakeFirst();
        if (!proposal || !file) return { sent: 0 };
        // The one who uploaded the original and the one who approved the posting, while they are members; a mailed original
        // whose approver has left goes to the owners and admins.
        const named = [...new Set([file.created_by, proposal.decided_by].filter((u): u is string => u !== null))];
        const members =
          named.length === 0 ? [] : (await ctx.trx.selectFrom('ludy_kernel.tenant_member').select('user_id').where('org_id', '=', ctx.orgId).where('user_id', 'in', named).execute()).map((r) => r.user_id);
        const users = members.length > 0 ? members : await ownersAndAdmins(ctx);
        const sent = await notifyMembers(ctx, {
          kind: ORIGINAL_FLAGGED,
          users,
          key: `original_flagged:${proposal.id}:${e.data.fileId}`,
          subject: { type: 'kernel.proposal', id: proposal.id },
          // The posted proposal's entity: a member limited to other entities never sees it (#1280). Its title is read when
          // the notice is shown, never copied (#1977).
          legalEntityId: proposal.legal_entity_id,
          detail: { differs: e.data.differs ? 'true' : 'false', signature: e.data.signature },
          eventId: event.id,
        });
        return { sent };
      }
      case 'kernel.personal_data.notified': {
        // Each author named by an owner's notice (kernel.personal_data.notify): how many of their private notes and
        // to-dos mention the person, never which, what they say or who the person is. The owner who sent it is left
        // out, as for every notification (they know).
        const e = z
          .object({ authors: z.array(z.object({ userId: zId, notes: z.number().int().nonnegative(), todos: z.number().int().nonnegative(), meetings: z.number().int().nonnegative().default(0) })).min(1).max(PERSONAL_DATA_NOTICE_ITEMS) })
          .safeParse(event.payload);
        if (!e.success) return { sent: 0 };
        let sent = 0;
        for (const author of e.data.authors) {
          sent += await notifyMembers(ctx, {
            kind: PERSONAL_DATA_NOTICE,
            users: [author.userId],
            key: `personal_data_notice:${event.id}`,
            // Under an entity the author sees (the notification's le_scope policy, #1280), as a to-do's reminder is.
            legalEntityId: await uploaderEntity(ctx, author.userId),
            detail: { notes: String(author.notes), todos: String(author.todos), ...(author.meetings > 0 ? { meetings: String(author.meetings) } : {}) },
            eventId: event.id,
            actor: event.actor,
            required: true,
            databaseClock: true,
          });
        }
        return { sent };
      }
      case 'kernel.task.comment_mentioned': {
        const e = z
          .object({
            taskId: zId,
            commentId: zId,
            mentionedUserIds: z.array(zId).min(1).max(TASK_COMMENT_MENTIONS_MAX),
          })
          .safeParse(event.payload);
        if (!e.success) return { sent: 0 };
        const task = await ctx.trx
          .selectFrom('ludy_kernel.task')
          .select(['id', 'legal_entity_id'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', e.data.taskId)
          .executeTakeFirst();
        if (!task) return { sent: 0 };
        const comment = await ctx.trx
          .selectFrom('ludy_kernel.task_comment')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', e.data.commentId)
          .where('task_id', '=', task.id)
          .executeTakeFirst();
        if (!comment) return { sent: 0 };
        const candidates = [...new Set(e.data.mentionedUserIds)];
        let recipients = candidates;
        if (ctx.installed('projects')) {
          const { rows: eligibleRows } = await sql<{ user_id: string }>`
            SELECT tm.user_id
              FROM ludy_kernel.tenant_member tm
             WHERE tm.org_id = ${ctx.orgId}::uuid
               AND tm.user_id = ANY(${candidates}::uuid[])
               AND NOT EXISTS (
                 SELECT 1
                   FROM ludy_projects.project_task pt
                   JOIN ludy_projects.project p
                     ON p.org_id = pt.org_id AND p.id = pt.project_id
                  WHERE pt.org_id = ${ctx.orgId}::uuid
                    AND pt.task_id = ${task.id}::uuid
                    AND p.visibility <> 'org'
                    AND tm.role NOT IN ('owner', 'admin')
                    AND tm.user_id IS DISTINCT FROM p.owner_user_id
                    AND NOT EXISTS (
                      SELECT 1
                        FROM ludy_projects.project_member pm
                       WHERE pm.org_id = p.org_id
                         AND pm.project_id = p.id
                         AND pm.user_id = tm.user_id
                    )
               )`.execute(ctx.trx);
          recipients = eligibleRows.map((r) => r.user_id);
        }
        if (recipients.length === 0) return { sent: 0 };
        // Never copy comment body or task title into detail (#1977); title is read live from kernel.task.
        const detail = { commentId: e.data.commentId };
        if (task.legal_entity_id !== null) {
          const sent = await notifyMembers(ctx, {
            kind: TASK_COMMENT_MENTION,
            users: recipients,
            key: `task_comment_mention:${e.data.commentId}`,
            subject: { type: 'kernel.task', id: task.id },
            legalEntityId: task.legal_entity_id,
            detail,
            eventId: event.id,
            actor: event.actor,
            databaseClock: true,
          });
          return { sent };
        }
        let sent = 0;
        for (const userId of recipients) {
          sent += await notifyMembers(ctx, {
            kind: TASK_COMMENT_MENTION,
            users: [userId],
            key: `task_comment_mention:${e.data.commentId}`,
            subject: { type: 'kernel.task', id: task.id },
            legalEntityId: await uploaderEntity(ctx, userId),
            detail,
            eventId: event.id,
            actor: event.actor,
            databaseClock: true,
          });
        }
        return { sent };
      }
      case 'kernel.conversation.note_mentioned': {
        const e = z
          .object({
            conversationId: zId,
            noteId: zId,
            mentionedUserIds: z.array(zId).min(1).max(TASK_COMMENT_MENTIONS_MAX),
          })
          .safeParse(event.payload);
        if (!e.success) return { sent: 0 };
        const note = await ctx.trx
          .selectFrom('ludy_kernel.conversation_note')
          .select('conversation_id')
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', e.data.noteId)
          .executeTakeFirst();
        if (!note) return { sent: 0 };
        const conv = await ctx.trx
          .selectFrom('ludy_kernel.conversation')
          .select(['id', 'kind', 'channel_connection_id'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', note.conversation_id)
          .executeTakeFirst();
        if (!conv) return { sent: 0 };
        const recipients = await filterReadableMentionUserIds(ctx, conv, e.data.mentionedUserIds);
        if (recipients.length === 0) return { sent: 0 };
        let sent = 0;
        for (const userId of recipients) {
          sent += await notifyMembers(ctx, {
            kind: CONVERSATION_NOTE_MENTION,
            users: [userId],
            key: `conversation_note_mention:${e.data.noteId}`,
            subject: { type: 'kernel.conversation', id: conv.id },
            legalEntityId: await uploaderEntity(ctx, userId),
            detail: { noteId: e.data.noteId },
            eventId: event.id,
            actor: event.actor,
          });
        }
        return { sent };
      }
      case 'projects.weekly_status.sent': {
        if (!ctx.installed('projects')) return { sent: 0 };
        const e = z.object({ projectId: zId, userIds: z.array(zId).min(1).max(200) }).safeParse(event.payload);
        if (!e.success) return { sent: 0 };
        let sent = 0;
        for (const userId of new Set(e.data.userIds)) {
          sent += await notifyMembers(ctx, {
            kind: PROJECTS_WEEKLY_STATUS,
            users: [userId],
            key: `projects_weekly_status:${event.id}`,
            subject: { type: 'projects.project', id: e.data.projectId },
            legalEntityId: await uploaderEntity(ctx, userId),
            detail: {},
            eventId: event.id,
            actor: event.actor,
            databaseClock: true,
          });
        }
        return { sent };
      }
      case 'projects.comms.message.posted': {
        if (!ctx.installed('projects')) return { sent: 0 };
        const e = z
          .object({
            projectId: zId,
            channelId: zId,
            threadId: zId,
            messageId: zId,
            mentionUserIds: z.array(zId).max(50),
            participantUserIds: z.array(zId).max(200),
          })
          .safeParse(event.payload);
        if (!e.success) return { sent: 0 };
        const project = await ctx.trx
          .selectFrom('ludy_projects.project')
          .select(['id', 'visibility', 'owner_user_id'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', e.data.projectId)
          .executeTakeFirst();
        if (!project) return { sent: 0 };

        const allCandidates = [...new Set([...e.data.mentionUserIds, ...e.data.participantUserIds])];
        if (allCandidates.length === 0) return { sent: 0 };

        // Filter to members who can see the project (private projects: owner/admin, project owner, or project_member)
        // and who have not muted the thread.
        const { rows: eligibleRows } = await sql<{ user_id: string }>`
          SELECT tm.user_id
            FROM ludy_kernel.tenant_member tm
           WHERE tm.org_id = ${ctx.orgId}::uuid
             AND tm.user_id = ANY(${allCandidates}::uuid[])
             AND (
               ${project.visibility === 'org'}
               OR tm.role IN ('owner', 'admin')
               OR tm.user_id = ${project.owner_user_id}::uuid
               OR EXISTS (
                 SELECT 1
                   FROM ludy_projects.project_member pm
                  WHERE pm.org_id = tm.org_id
                    AND pm.project_id = ${project.id}::uuid
                    AND pm.user_id = tm.user_id
               )
             )
             AND NOT EXISTS (
               SELECT 1
                 FROM ludy_projects.project_comms_read pcr
                WHERE pcr.org_id = tm.org_id
                  AND pcr.thread_id = ${e.data.threadId}::uuid
                  AND pcr.user_id = tm.user_id
                  AND pcr.muted = true
             )`.execute(ctx.trx);
        const eligibleSet = new Set(eligibleRows.map((r) => r.user_id));
        const mentionedUsers = [...new Set(e.data.mentionUserIds)].filter((u) => eligibleSet.has(u));
        const mentionedSet = new Set(mentionedUsers);
        const replyUsers = [...new Set(e.data.participantUserIds)].filter((u) => eligibleSet.has(u) && !mentionedSet.has(u));

        const detail = {
          projectId: e.data.projectId,
          channelId: e.data.channelId,
          threadId: e.data.threadId,
          messageId: e.data.messageId,
        };
        let sent = 0;
        if (mentionedUsers.length > 0) {
          sent += await notifyMembers(ctx, {
            kind: PROJECTS_COMMS_MENTION,
            users: mentionedUsers,
            key: `projects_comms_mention:${e.data.messageId}`,
            subject: { type: 'projects.project_comms_thread', id: e.data.threadId },
            detail,
            eventId: event.id,
            actor: event.actor,
            databaseClock: true,
          });
        }
        if (replyUsers.length > 0) {
          sent += await notifyMembers(ctx, {
            kind: PROJECTS_COMMS_REPLY,
            users: replyUsers,
            key: `projects_comms_reply:${e.data.messageId}`,
            subject: { type: 'projects.project_comms_thread', id: e.data.threadId },
            detail,
            eventId: event.id,
            actor: event.actor,
            databaseClock: true,
          });
        }
        return { sent };
      }
      case 'projects.work_order.submitted': {
        if (!ctx.installed('projects') || (await offAppsOf(ctx.trx, ctx.orgId)).includes('projects')) {
          return { sent: 0 };
        }
        const e = z
          .object({
            projectId: zId,
            workOrderId: zId,
            submissionId: zId,
            roundNumber: z.number().int().positive(),
          })
          .safeParse(event.payload);
        if (!e.success) return { sent: 0 };

        const project = await ctx.trx
          .selectFrom('ludy_projects.project')
          .select(['id', 'visibility', 'owner_user_id', 'status', 'is_template'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', e.data.projectId)
          .executeTakeFirst();
        if (!project || project.is_template || project.status === 'archived') return { sent: 0 };

        const wo = await ctx.trx
          .selectFrom('ludy_projects.project_work_order')
          .select(['id', 'project_id', 'created_by', 'status'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', e.data.workOrderId)
          .executeTakeFirst();
        if (!wo || wo.project_id !== project.id || wo.status !== 'submitted') return { sent: 0 };

        // Skip stale events whose submission round was already decided or superseded.
        const pendingSub = await ctx.trx
          .selectFrom('ludy_projects.project_work_order_submission')
          .select(['id'])
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', project.id)
          .where('work_order_id', '=', wo.id)
          .where('id', '=', e.data.submissionId)
          .where('round_no', '=', e.data.roundNumber)
          .where('decision', '=', 'pending')
          .executeTakeFirst();
        if (!pendingSub) return { sent: 0 };

        const primaryCandidates = [
          ...new Set([project.owner_user_id, wo.created_by].filter((id): id is string => typeof id === 'string')),
        ];
        let recipientRows: Array<{ user_id: string; role: string }> = [];
        if (primaryCandidates.length > 0) {
          const { rows } = await sql<{ user_id: string; role: string }>`
            SELECT tm.user_id, tm.role
              FROM ludy_kernel.tenant_member tm
             WHERE tm.org_id = ${ctx.orgId}::uuid
               AND tm.user_id = ANY(${primaryCandidates}::uuid[])
               AND (
                 tm.role IN ('owner', 'admin')
                 OR (tm.role <> 'viewer' AND tm.user_id = ${project.owner_user_id}::uuid)
               )`.execute(ctx.trx);
          recipientRows = rows;
        }
        if (recipientRows.length === 0) {
          const { rows } = await sql<{ user_id: string; role: string }>`
            SELECT tm.user_id, tm.role
              FROM ludy_kernel.tenant_member tm
             WHERE tm.org_id = ${ctx.orgId}::uuid
               AND tm.role IN ('owner', 'admin')
             ORDER BY tm.user_id
             LIMIT 200`.execute(ctx.trx);
          recipientRows = rows;
        }
        if (recipientRows.length === 0) return { sent: 0 };

        const adminUsers: string[] = [];
        const memberOwners: string[] = [];
        for (const r of recipientRows) {
          if (r.role === 'owner' || r.role === 'admin') {
            adminUsers.push(r.user_id);
          } else {
            memberOwners.push(r.user_id);
          }
        }

        const detail = {
          projectId: project.id,
          workOrderId: wo.id,
          submissionId: e.data.submissionId,
          roundNumber: String(e.data.roundNumber),
        };
        let sent = 0;
        if (adminUsers.length > 0) {
          sent += await notifyMembers(ctx, {
            kind: PROJECTS_WORK_ORDER_SUBMITTED,
            users: adminUsers,
            key: `projects_work_order_submitted:${e.data.submissionId}`,
            subject: { type: 'projects.project', id: project.id },
            detail,
            eventId: event.id,
            actor: event.actor,
            databaseClock: true,
          });
        }
        for (const userId of new Set(memberOwners)) {
          sent += await notifyMembers(ctx, {
            kind: PROJECTS_WORK_ORDER_SUBMITTED,
            users: [userId],
            key: `projects_work_order_submitted:${e.data.submissionId}`,
            subject: { type: 'projects.project', id: project.id },
            legalEntityId: await uploaderEntity(ctx, userId),
            detail,
            eventId: event.id,
            actor: event.actor,
            databaseClock: true,
          });
        }
        return { sent };
      }
      case 'ads.autopilot.notified': {
        if (!ctx.installed('ads') || (await offAppsOf(ctx.trx, ctx.orgId)).includes('ads')) {
          return { sent: 0 };
        }
        const e = z
          .object({
            adAccountId: zId,
            noticeKind: z.enum(['paused', 'escalated']),
            reasonCode: z.enum(ADS_AUTOPILOT_REASON_CODES),
            day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
            legalEntityId: zId,
          })
          .safeParse(event.payload);
        if (!e.success) return { sent: 0 };
        const kind = e.data.noticeKind === 'paused' ? ADS_AUTOPILOT_PAUSED : ADS_AUTOPILOT_ESCALATED;
        const sent = await notifyMembers(ctx, {
          kind,
          users: await ownersAndAdmins(ctx),
          key: `${kind}:${e.data.adAccountId}:${e.data.day}:${e.data.reasonCode}`,
          subject: { type: 'ads.ad_account', id: e.data.adAccountId },
          legalEntityId: e.data.legalEntityId,
          detail: {
            adAccountId: e.data.adAccountId,
            reasonCode: e.data.reasonCode,
            day: e.data.day,
          },
          eventId: event.id,
          required: true,
        });
        return { sent };
      }
      case 'messenger.message.mentioned': {
        if (!ctx.installed('messenger') || (await offAppsOf(ctx.trx, ctx.orgId)).includes('messenger')) {
          return { sent: 0 };
        }
        const e = z
          .object({
            channelId: zId,
            messageId: zId,
            parentMessageId: zId.nullable().optional(),
            mentionedUserIds: z.array(zId).min(1).max(25),
          })
          .safeParse(event.payload);
        if (!e.success) return { sent: 0 };

        const channel = await ctx.trx
          .selectFrom('ludy_messenger.channel')
          .select(['id', 'kind', 'archived_at'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', e.data.channelId)
          .executeTakeFirst();
        if (!channel || channel.archived_at !== null) return { sent: 0 };

        const message = await ctx.trx
          .selectFrom('ludy_messenger.message')
          .select(['id', 'channel_id', 'deleted_at'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', e.data.messageId)
          .executeTakeFirst();
        if (!message || message.channel_id !== channel.id || message.deleted_at !== null) return { sent: 0 };

        const candidateIds = [...new Set(e.data.mentionedUserIds)];
        const { rows: eligibleRows } = await sql<{ user_id: string }>`
          SELECT tm.user_id
          FROM ludy_kernel.tenant_member tm
          WHERE tm.org_id = ${ctx.orgId}::uuid
            AND tm.user_id = ANY(${candidateIds}::uuid[])
            AND (
              ${channel.kind === 'public'}
              OR EXISTS (
                SELECT 1
                FROM ludy_messenger.channel_member cm
                WHERE cm.org_id = tm.org_id
                  AND cm.channel_id = ${channel.id}::uuid
                  AND cm.user_id = tm.user_id
              )
            )
            AND NOT EXISTS (
              SELECT 1
              FROM ludy_messenger.channel_member cm
              WHERE cm.org_id = tm.org_id
                AND cm.channel_id = ${channel.id}::uuid
                AND cm.user_id = tm.user_id
                AND cm.muted = true
            )`.execute(ctx.trx);

        if (eligibleRows.length === 0) return { sent: 0 };

        const detail: Record<string, string> = {
          channelId: channel.id,
          messageId: message.id,
          ...(e.data.parentMessageId ? { parentMessageId: e.data.parentMessageId } : {}),
        };

        const byEntity = new Map<string | null, string[]>();
        for (const row of eligibleRows) {
          const entityId = await uploaderEntity(ctx, row.user_id);
          const group = byEntity.get(entityId) ?? [];
          group.push(row.user_id);
          byEntity.set(entityId, group);
        }

        let sent = 0;
        for (const [legalEntityId, users] of byEntity) {
          sent += await notifyMembers(ctx, {
            kind: MESSENGER_MENTION,
            users,
            key: `messenger_mention:${message.id}`,
            subject: { type: 'messenger.message', id: message.id },
            legalEntityId,
            detail,
            eventId: event.id,
            actor: event.actor,
            databaseClock: true,
          });
        }
        return { sent };
      }
      default:
        return { sent: 0 };
    }
  },
});

export interface NotificationItem {
  id: string;
  kind: string;
  subjectType: string | null;
  subjectId: string | null;
  legalEntityId?: string;
  detail: Record<string, string>;
  // True when the title in `detail` is a task title an AI coworker wrote (#4421); left out for any other notice.
  tainted?: boolean;
  createdAt: string;
  read: boolean;
}

function requireUser(ctx: Pick<CommandContext, 'actor'>): string {
  if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  return ctx.actor.userId;
}

// The viewer's newest notifications, how many are unread (up to NOTIFICATION_UNREAD_CAP + 1) and the kinds they turned
// off. A proposal that is no longer pending is not waiting for anyone, so its notification is shown read. The subject's
// title (a proposal's or task's) or file name is read here, as the viewer may read it, never kept with the notice: a
// value the personal-data erasure redacts in the task leaves no copy behind (#1977). A notice written before keeps the
// copy it was written with, which is shown only when its subject is gone; dropping those copies is an owner decision
// (#1958).
export const notificationList = defineQuery({
  name: 'kernel.notification.list',
  input: z.object({}),
  access: ALL,
  handler: async (ctx): Promise<{ items: NotificationItem[]; unread: number; unreadWork: number; muted: string[] }> => {
    const me = requireUser(ctx);
    const settled = sql<boolean>`(n.kind = ${APPROVAL_WAITING} AND NOT EXISTS (
      SELECT 1 FROM ludy_kernel.proposal p WHERE p.org_id = n.org_id AND p.id = n.subject_id AND p.status = 'pending'))`;
    const { rows } = await sql<{
      id: string;
      kind: string;
      subject_type: string | null;
      subject_id: string | null;
      legal_entity_id: string;
      detail: Record<string, unknown>;
      subject_title: string | null;
      subject_kind: string | null;
      subject_tainted: boolean | null;
      subject_filename: string | null;
      created_at: Date;
      read: boolean;
    }>`
      SELECT n.id, n.kind, n.subject_type, n.subject_id, n.legal_entity_id, n.detail, n.created_at, (n.read_at IS NOT NULL OR ${settled}) AS read,
             CASE n.subject_type
               WHEN 'kernel.proposal' THEN (SELECT p.title FROM ludy_kernel.proposal p WHERE p.org_id = n.org_id AND p.id = n.subject_id)
               WHEN 'kernel.task' THEN (SELECT t.title FROM ludy_kernel.task t WHERE t.org_id = n.org_id AND t.id = n.subject_id)
             END AS subject_title,
             CASE WHEN n.subject_type = 'kernel.proposal'
               THEN (SELECT p.kind FROM ludy_kernel.proposal p WHERE p.org_id = n.org_id AND p.id = n.subject_id)
             END AS subject_kind,
             CASE WHEN n.subject_type = 'kernel.task'
               THEN (SELECT t.tainted FROM ludy_kernel.task t WHERE t.org_id = n.org_id AND t.id = n.subject_id)
             END AS subject_tainted,
             CASE WHEN n.subject_type = 'kernel.file'
               THEN (SELECT f.filename FROM ludy_kernel.file f WHERE f.org_id = n.org_id AND f.id = n.subject_id)
             END AS subject_filename
      FROM ludy_kernel.notification n
      WHERE n.org_id = ${ctx.orgId} AND n.user_id = ${me}
      ORDER BY n.created_at DESC, n.id DESC
      LIMIT ${NOTIFICATION_LIST_LIMIT}`.execute(ctx.trx);
    const projectNames = new Map<string, string>();
    if (ctx.installed('projects')) {
      const projectIds = [
        ...new Set(rows.filter((r) => r.subject_type === 'projects.project' && r.subject_id !== null).map((r) => r.subject_id as string)),
      ];
      for (const projectId of projectIds) {
        try {
          const answer = await ctx.query<{ name?: string }>('projects.project.get', { id: projectId });
          if (answer.status === 'ok' && typeof answer.value?.name === 'string') {
            projectNames.set(projectId, answer.value.name);
          }
        } catch {
          // Project deleted or inaccessible: still display notification without its live title.
        }
      }
    }
    const unread = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM (
        SELECT 1 FROM ludy_kernel.notification n
        WHERE n.org_id = ${ctx.orgId} AND n.user_id = ${me} AND n.read_at IS NULL AND NOT ${settled}
        LIMIT ${NOTIFICATION_UNREAD_CAP + 1}
      ) u`.execute(ctx.trx);
    // `unread` without the notices that a finance proposal waits for the viewer: Home's list counts those proposals (finance.today), so the bell does not
    // count them twice. Counted on its own so the cap of `unread` cannot hide the others.
    const unreadWork = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM (
        SELECT 1 FROM ludy_kernel.notification n
        WHERE n.org_id = ${ctx.orgId} AND n.user_id = ${me} AND n.read_at IS NULL AND NOT ${settled}
          AND NOT (n.kind = ${APPROVAL_WAITING}
                   AND EXISTS (SELECT 1 FROM ludy_kernel.proposal p WHERE p.org_id = n.org_id AND p.id = n.subject_id AND p.command LIKE 'finance.%'))
        LIMIT ${NOTIFICATION_UNREAD_CAP + 1}
      ) u`.execute(ctx.trx);
    const muted = await ctx.trx.selectFrom('ludy_kernel.notification_mute').select('kind').where('org_id', '=', ctx.orgId).where('user_id', '=', me).orderBy('kind').execute();
    return {
      items: rows.map((r) => {
        const resolvedTitle =
          r.subject_type === 'kernel.proposal' && r.subject_kind !== null && r.subject_title !== null
            ? vyLyDraftTitleForRole(r.subject_kind, r.subject_title, ctx.role)
            : (r.subject_title ?? (r.subject_type === 'projects.project' && r.subject_id ? (projectNames.get(r.subject_id) ?? null) : null));
        return {
          id: r.id,
          kind: r.kind,
          subjectType: r.subject_type,
          subjectId: r.subject_id,
          legalEntityId: r.legal_entity_id,
          detail: {
            ...Object.fromEntries(Object.entries(r.detail ?? {}).filter((e): e is [string, string] => typeof e[1] === 'string')),
            ...(resolvedTitle !== null ? { title: resolvedTitle.slice(0, 200) } : {}),
            ...(r.subject_filename !== null ? { filename: r.subject_filename.slice(0, 200) } : {}),
          },
          ...(r.subject_tainted === true ? { tainted: true } : {}),
          createdAt: r.created_at.toISOString(),
          read: r.read,
        };
      }),
      unread: unread.rows[0]?.n ?? 0,
      unreadWork: unreadWork.rows[0]?.n ?? 0,
      muted: muted.map((m) => m.kind),
    };
  },
});

// Marks the viewer's own notifications read: the ones named, or all of them.
export const notificationRead = defineCommand({
  name: 'kernel.notification.read',
  input: z.union([z.strictObject({ ids: z.array(zId).min(1).max(100) }), z.strictObject({ all: z.literal(true) })]),
  risk: 'R1',
  sideEffect: 'internal',
  access: ALL,
  handler: async (ctx, input) => {
    const me = requireUser(ctx);
    let q = ctx.trx.updateTable('ludy_kernel.notification').set({ read_at: ctx.now }).where('org_id', '=', ctx.orgId).where('user_id', '=', me).where('read_at', 'is', null);
    if ('ids' in input) q = q.where('id', 'in', input.ids);
    const done = await q.executeTakeFirst();
    return { read: Number(done.numUpdatedRows) };
  },
});

// Turns a kind of notification off, or back on, for the viewer.
export const notificationMute = defineCommand({
  name: 'kernel.notification.mute',
  input: z.strictObject({ kind: zNotificationKind, muted: z.boolean() }),
  risk: 'R1',
  sideEffect: 'internal',
  access: ALL,
  handler: async (ctx, input) => {
    const me = requireUser(ctx);
    if (input.muted) {
      await ctx.trx
        .insertInto('ludy_kernel.notification_mute')
        .values({ org_id: ctx.orgId, user_id: me, kind: input.kind, created_at: ctx.now })
        .onConflict((oc) => oc.columns(['org_id', 'user_id', 'kind']).doNothing())
        .execute();
    } else {
      await ctx.trx.deleteFrom('ludy_kernel.notification_mute').where('org_id', '=', ctx.orgId).where('user_id', '=', me).where('kind', '=', input.kind).execute();
    }
    return { kind: input.kind, muted: input.muted };
  },
});

// Maximum age of unread notifications surfaced to the desktop tray feed (matches web/native push TTL).
export const DESKTOP_FEED_MAX_AGE_HOURS = 24;

// Content-free desktop notification feed (#4886, ADR-0059): reads only unread, unmuted, recent notifications
// of allowlisted desktop-pushable kinds and verifies live access per subject (pending approval eligibility,
// conversation read access, meeting reader + retention + module enablement). Returns opaque metadata only:
// never titles, filenames, customer names, message bodies, amounts, or free-text details.
export const notificationDesktopFeed = defineQuery({
  name: 'kernel.notification.desktop_feed',
  input: z.strictObject({}),
  access: ALL,
  extension: { scope: 'notifications' },
  handler: async (ctx): Promise<{ items: DesktopNotificationItem[] }> => {
    const me = requireUser(ctx);
    const kinds = [...DESKTOP_FEED_KINDS];
    const { rows } = await sql<{
      id: string;
      kind: string;
      subject_type: string | null;
      subject_id: string | null;
      created_at: Date;
    }>`
      SELECT n.id, n.kind, n.subject_type, n.subject_id, n.created_at
      FROM ludy_kernel.notification n
      WHERE n.org_id = ${ctx.orgId}
        AND n.user_id = ${me}
        AND n.read_at IS NULL
        AND n.kind = ANY(${kinds}::text[])
        AND n.created_at > pg_catalog.now() - pg_catalog.make_interval(hours => ${DESKTOP_FEED_MAX_AGE_HOURS}::int)
        AND NOT EXISTS (
          SELECT 1 FROM ludy_kernel.notification_mute x
          WHERE x.org_id = n.org_id AND x.user_id = n.user_id AND x.kind = n.kind
        )
        AND (
          n.kind <> ${APPROVAL_WAITING}
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.proposal p
            WHERE p.org_id = n.org_id AND p.id = n.subject_id AND p.status = 'pending'
          )
        )
      ORDER BY n.created_at DESC, n.id DESC
      LIMIT ${NOTIFICATION_LIST_LIMIT}`.execute(ctx.trx);

    if (rows.length === 0) return { items: [] };

    const offApps = new Set(await offAppsOf(ctx.trx, ctx.orgId));

    const proposalIds = [...new Set(
      rows.filter((r) => r.kind === APPROVAL_WAITING && r.subject_type === 'kernel.proposal' && r.subject_id !== null).map((r) => r.subject_id as string),
    )];
    const readableProposals = new Map<
      string,
      { command: string; status: string; eligible_approvers: string[] | null; authors: unknown; co_authors: string[] | null }
    >();
    if (proposalIds.length > 0) {
      const proposals = await ctx.trx
        .selectFrom('ludy_kernel.proposal')
        .select(['id', 'command', 'status', 'eligible_approvers', 'authors', 'co_authors'])
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', proposalIds)
        .execute();
      const voucherProposalIds = proposals.filter((p) => p.command === 'finance.voucher.record').map((p) => p.id);
      const editorsByProposal = await recurringTemplateEditorIdsForProposals(ctx.trx, ctx.orgId, voucherProposalIds);
      for (const p of proposals) readableProposals.set(p.id, mergeRecurringCoAuthors(p, editorsByProposal.get(p.id)));
    }

    const conversationIds = [...new Set(
      rows.filter((r) => r.kind === 'kernel.conversation_new' && r.subject_type === 'kernel.conversation' && r.subject_id !== null).map((r) => r.subject_id as string),
    )];
    const readableConversations = new Set<string>();
    if (conversationIds.length > 0) {
      const { rows: convRows } = await sql<{ id: string }>`
        SELECT c.id FROM ludy_kernel.conversation c
        WHERE c.org_id = ${ctx.orgId}::uuid AND c.id = ANY(${conversationIds}::uuid[])`.execute(ctx.trx);
      for (const c of convRows) readableConversations.add(c.id);
    }

    const meetingsAllowed = ctx.installed('meetings') && !offApps.has('meetings');
    const meetingIds = meetingsAllowed
      ? [...new Set(
          rows
            .filter((r) => (r.kind === 'meetings.summary_ready' || r.kind === 'meetings.tracker_alert') && r.subject_type === 'meetings.meeting' && r.subject_id !== null)
            .map((r) => r.subject_id as string),
        )]
      : [];
    const readableMeetings = new Set<string>();
    if (meetingIds.length > 0) {
      const { rows: meetingRows } = await sql<{ id: string }>`
        SELECT mt.id FROM ludy_meetings.meeting mt
        WHERE mt.org_id = ${ctx.orgId}::uuid
          AND mt.id = ANY(${meetingIds}::uuid[])
          AND ludy_meetings.is_meeting_reader(${ctx.orgId}::uuid, mt.id, ${me}::uuid)
          AND (mt.text_retention_date IS NULL OR mt.text_retention_date > ((pg_catalog.now() AT TIME ZONE 'UTC') + interval '7 hours')::date)`.execute(ctx.trx);
      for (const m of meetingRows) readableMeetings.add(m.id);
    }

    const items: DesktopNotificationItem[] = [];
    for (const r of rows) {
      if (r.kind === APPROVAL_WAITING) {
        if (r.subject_type !== 'kernel.proposal' || r.subject_id === null) continue;
        const proposal = readableProposals.get(r.subject_id);
        if (!proposal || proposal.status !== 'pending') continue;
        const app = proposal.command.split('.', 1)[0] ?? '';
        if (!app || (app !== 'kernel' && (!ctx.installed(app) || offApps.has(app)))) continue;
        const decision = await decideApproval(ctx.trx, ctx.orgId, ctx.actor, proposal, { lock: false });
        if (decision.reason !== 'ok') continue;
      } else if (r.kind === 'kernel.conversation_new') {
        if (r.subject_type !== 'kernel.conversation' || r.subject_id === null || !readableConversations.has(r.subject_id)) continue;
      } else if (r.kind === 'meetings.summary_ready' || r.kind === 'meetings.tracker_alert') {
        if (!meetingsAllowed || r.subject_type !== 'meetings.meeting' || r.subject_id === null || !readableMeetings.has(r.subject_id)) continue;
      } else if (r.kind === 'meetings.morning' || r.kind === 'meetings.weekly') {
        if (!meetingsAllowed) continue;
      } else {
        continue;
      }

      items.push({
        id: r.id,
        kind: r.kind as DesktopFeedKind,
        subjectType: r.subject_type,
        subjectId: r.subject_id,
        createdAt: r.created_at.toISOString(),
        read: false,
      });
    }

    return { items };
  },
});

export const notificationCommands = [notificationDispatch, notificationRead, notificationMute];
export const notificationQueries = [notificationList, notificationDesktopFeed];
