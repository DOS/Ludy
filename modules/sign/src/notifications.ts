// SPDX-License-Identifier: AGPL-3.0-only
// In-app notifications for eSign Slice 9a pre-send internal approvals (#6346, ADR-0053).
// Dispatches zero-free-text notifications (`detail: { round }`) while enforcing org_app_on,
// active non-viewer membership, hr_contract confidentiality, and meeting_minutes reader visibility.
import { sql } from 'kysely';
import { z } from 'zod';
import { notifyMembers, outboxEvent } from '@ludy/kernel';
import { zId } from '@ludy/kernel-contract';
import { defineCommand } from '@ludy/kernel-runtime';
import { canAccessEnvelopeRow } from './hr-visibility.ts';
import type { SignCommandList } from './shared.ts';

export const SIGN_APPROVAL_REQUESTED_EVENT = 'sign.approval.requested';
export const SIGN_APPROVAL_APPROVED_EVENT = 'sign.approval.approved';
export const SIGN_APPROVAL_CHANGES_REQUESTED_EVENT = 'sign.approval.changes_requested';

export const SIGN_NOTIFYING_EVENTS = [
  SIGN_APPROVAL_REQUESTED_EVENT,
  SIGN_APPROVAL_APPROVED_EVENT,
  SIGN_APPROVAL_CHANGES_REQUESTED_EVENT,
] as const;

export const SIGN_APPROVAL_REQUESTED_KIND = 'sign.approval_requested';
export const SIGN_APPROVAL_APPROVED_KIND = 'sign.approval_approved';
export const SIGN_APPROVAL_CHANGES_REQUESTED_KIND = 'sign.approval_changes_requested';

const zApprovalNotifyPayload = z.strictObject({
  envelopeId: zId,
  round: z.number().int().positive(),
  userIds: z.array(zId).min(1).max(10),
});

const signNotificationDispatch = defineCommand({
  name: 'sign.notification.dispatch',
  input: z.object({ eventId: zId }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input) => {
    const event = await outboxEvent(ctx, input.eventId);
    if (!event) return { sent: 0 };

    const parsed = zApprovalNotifyPayload.safeParse(event.payload);
    if (!parsed.success) return { sent: 0 };
    const { envelopeId, round, userIds } = parsed.data;

    const env = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select([
        'id',
        'status',
        'source_kind',
        'source_id',
        'created_by',
        'approval_status',
        'approval_round',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', envelopeId)
      .executeTakeFirst();

    if (!env || env.status !== 'draft' || env.approval_round !== round) {
      return { sent: 0 };
    }

    if (event.type === SIGN_APPROVAL_REQUESTED_EVENT && env.approval_status !== 'pending') {
      return { sent: 0 };
    }
    if (event.type === SIGN_APPROVAL_APPROVED_EVENT && env.approval_status !== 'approved') {
      return { sent: 0 };
    }
    if (
      event.type === SIGN_APPROVAL_CHANGES_REQUESTED_EVENT &&
      env.approval_status !== 'changes_requested'
    ) {
      return { sent: 0 };
    }

    const uniqueUserIds = Array.from(new Set(userIds));
    const { rows: memberRows } = await sql<{ user_id: string; role: 'owner' | 'admin' | 'member' }>`
      SELECT user_id, role
      FROM ludy_sign.active_member_roles_for_users(${ctx.orgId}::uuid, ${uniqueUserIds}::uuid[])
    `.execute(ctx.trx);
    const roleByUid = new Map(memberRows.map((m) => [m.user_id, m.role]));

    let pendingApproverSet: Set<string> | null = null;
    if (event.type === SIGN_APPROVAL_REQUESTED_EVENT) {
      const stepRows = await ctx.trx
        .selectFrom('ludy_sign.envelope_approval_step')
        .select(['approver_user_id'])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', env.id)
        .where('round', '=', round)
        .where('status', '=', 'pending')
        .execute();
      pendingApproverSet = new Set(stepRows.map((s) => s.approver_user_id));
    }

    const eligibleUsers: string[] = [];
    for (const uid of uniqueUserIds) {
      const role = roleByUid.get(uid) ?? null;
      if (!role) continue;
      if (pendingApproverSet && !pendingApproverSet.has(uid)) continue;
      if (
        !canAccessEnvelopeRow(
          { actor: { type: 'user', userId: uid, aal: 'aal1' }, role },
          { source_kind: env.source_kind, created_by: env.created_by },
        )
      ) {
        continue;
      }
      if (env.source_kind === 'meeting_minutes') {
        const { rows } = await sql<{ allowed: boolean }>`
          SELECT ludy_sign.is_meeting_minutes_reader_for_user(
            ${ctx.orgId}::uuid,
            ${env.source_id}::uuid,
            ${uid}::uuid
          ) AS allowed
        `.execute(ctx.trx);
        if (!rows[0]?.allowed) continue;
      }
      eligibleUsers.push(uid);
    }

    if (eligibleUsers.length === 0) return { sent: 0 };

    const kind =
      event.type === SIGN_APPROVAL_REQUESTED_EVENT
        ? SIGN_APPROVAL_REQUESTED_KIND
        : event.type === SIGN_APPROVAL_APPROVED_EVENT
          ? SIGN_APPROVAL_APPROVED_KIND
          : SIGN_APPROVAL_CHANGES_REQUESTED_KIND;

    const key =
      event.type === SIGN_APPROVAL_REQUESTED_EVENT
        ? `sign_approval_requested:${env.id}:r${round}`
        : event.type === SIGN_APPROVAL_APPROVED_EVENT
          ? `sign_approval_approved:${env.id}:r${round}`
          : `sign_approval_changes_requested:${env.id}:r${round}`;

    const sent = await notifyMembers(ctx, {
      kind,
      users: eligibleUsers,
      key,
      subject: { type: 'sign.envelope', id: env.id },
      detail: { round: String(round) },
      eventId: event.id,
      actor: event.actor,
    });
    return { sent };
  },
});

export const signNotificationCommands: SignCommandList = [signNotificationDispatch];
