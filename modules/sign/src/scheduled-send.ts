// SPDX-License-Identifier: AGPL-3.0-only
// eSign Slice 81 (#8503): scheduled send ("send later"). A writer schedules a sendable draft for a
// future time; scheduling records that person's approval to send the draft as it is at that moment.
// The worker sweep (apps/kernel sign-worker.ts) claims due drafts and sends them through the same
// send path as sign.envelope.send. Before it sends it re-checks that the content is unchanged since
// scheduling (content fingerprint) and that any pre-send approval is still valid; otherwise it does
// not send, clears the schedule and tells the person who scheduled it (or, when that person lost
// access, the creator or the owners and admins who can see the envelope).
import { sql } from 'kysely';
import { kernelManifest, notifyMembers } from '@ludy/kernel';
import {
  SIGN_SCHEDULE_GRACE_HOURS,
  SIGN_SCHEDULE_MAX_DAYS,
  SIGN_SCHEDULE_MIN_LEAD_MINUTES,
  tableWrite,
  zSignEnvelopeCancelScheduledSendInput,
  zSignEnvelopeScheduleSendInput,
  zSignEnvelopeScheduledSendFailInput,
  zSignEnvelopeScheduledSendRunInput,
  type SignEnvelopeCancelScheduledSendResult,
  type SignEnvelopeScheduleSendResult,
  type SignEnvelopeScheduledSendFailResult,
  type SignEnvelopeScheduledSendRunResult,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, type CommandContext } from '@ludy/kernel-runtime';
import { appendSigningEvent, canonicalJson, sha256Hex } from './events.ts';
import { assertCanAccessEnvelopeRow, canAccessEnvelopeRow } from './hr-visibility.ts';
import { assertCanAccessMeetingMinutesEnvelopeRow } from './meeting-visibility.ts';
import { signManifest } from './manifest.ts';
import { ENVELOPE_DEPOSIT_FREEZE_WRITE,
  MAIL_MESSAGE_WRITE,
  SIGNING_EVENT_WRITE,
  SIGNING_OTP_INVALIDATE_WRITE,
  SIGNING_TOKEN_WRITE,
  SIGN_WRITERS,
  WEBHOOK_DELIVERY_ENQUEUE_WRITE,
  actorLabelOfCtx,
  assertSystemCommand,
  computeEnvelopeApprovalContentHash,
  evaluateEnvelopeApprovalThreshold,
  assertQuoteDiscountApproved,
  sendDraftEnvelope, type SignCommandList } from './shared.ts';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export const SIGN_SCHEDULED_SEND_FAILED_KIND = 'sign.scheduled_send_failed';

/** Sources a scheduled send never applies to: minutes follow their meeting, archives are never sent. */
const UNSCHEDULABLE_SOURCES: ReadonlySet<string> = new Set(['meeting_minutes', 'external_archived']);

const SCHEDULE_COLUMNS = ['scheduled_send_at', 'scheduled_by', 'scheduled_content_hash'] as const;

const ENVELOPE_SCHEDULE_WRITE = tableWrite(signManifest.tables, 'ludy_sign', 'envelope', [
  ...SCHEDULE_COLUMNS,
  'version',
  'updated_at',
]);

const ENVELOPE_SCHEDULE_CLEAR_WRITE = tableWrite(signManifest.tables, 'ludy_sign', 'envelope', [...SCHEDULE_COLUMNS]);

const ENVELOPE_SCHEDULED_SEND_WRITE = tableWrite(signManifest.tables, 'ludy_sign', 'envelope', [
  'status',
  'sent_at',
  'version',
  'updated_at',
  ...SCHEDULE_COLUMNS,
]);

export type SignScheduleTimeError = 'SIGN_SCHEDULE_TOO_SOON' | 'SIGN_SCHEDULE_TOO_FAR' | 'SIGN_SCHEDULE_AFTER_EXPIRY';

export type ScheduledSendClock = () => Date;

const activeScheduledSendClocks: ScheduledSendClock[] = [];

/**
 * Invokes `fn` with an injected clock for `sign.envelope.scheduled_send_run`, removing the exact
 * clock reference on exit so overlapping calls sharing a test clock never clear early while keeping
 * the command input strictly `{ envelopeId }` (with no `.run` call that the job-egress AST scanner
 * treats as `CommandContext.run`).
 */
export async function withScheduledSendClock<T>(clock: ScheduledSendClock, fn: () => Promise<T>): Promise<T> {
  activeScheduledSendClocks.push(clock);
  try {
    return await fn();
  } finally {
    const idx = activeScheduledSendClocks.lastIndexOf(clock);
    if (idx !== -1) {
      activeScheduledSendClocks.splice(idx, 1);
    }
  }
}

/** Reads the injected scheduled-send clock if active, else `fallback`. */
export function resolveScheduledSendNow(fallback: Date): Date {
  const clock = activeScheduledSendClocks.at(-1);
  return clock ? clock() : fallback;
}

export interface ScheduledSendReminderSnapshot {
  auto_remind_cadence_enabled: boolean;
  reminder_first_days: number;
  reminder_repeat_days: number;
  reminder_max_count: number;
  reminder_custom_note: string | null;
}

/**
 * Combines the Slice 9 approval content fingerprint with the envelope's reminder cadence and custom
 * note into a 64-hex SHA-256 scheduled-send fingerprint. Keeping this separate from
 * `computeEnvelopeApprovalContentHash` ensures changing reminder cadence never invalidates an
 * existing pre-send internal approval, while changing reminder settings or note after scheduling
 * requires re-confirming the schedule.
 */
export function hashScheduledSendContent(
  approvalContentHash: string,
  reminders: ScheduledSendReminderSnapshot,
): string {
  return sha256Hex(
    canonicalJson({
      approval_content_hash: approvalContentHash,
      auto_remind_cadence_enabled: Boolean(reminders.auto_remind_cadence_enabled),
      reminder_first_days: Number(reminders.reminder_first_days),
      reminder_repeat_days: Number(reminders.reminder_repeat_days),
      reminder_max_count: Number(reminders.reminder_max_count),
      reminder_custom_note: reminders.reminder_custom_note ?? null,
    }),
  );
}

export async function computeEnvelopeScheduledSendHash(
  trx: CommandContext['trx'],
  orgId: string,
  envelopeId: string,
  precomputedApprovalHash?: string | undefined,
): Promise<string> {
  const [approvalHash, row] = await Promise.all([
    precomputedApprovalHash !== undefined
      ? Promise.resolve(precomputedApprovalHash)
      : computeEnvelopeApprovalContentHash(trx, orgId, envelopeId),
    trx
      .selectFrom('ludy_sign.envelope')
      .select([
        'auto_remind_cadence_enabled',
        'reminder_first_days',
        'reminder_repeat_days',
        'reminder_max_count',
        'reminder_custom_note',
      ])
      .where('org_id', '=', orgId)
      .where('id', '=', envelopeId)
      .executeTakeFirstOrThrow(),
  ]);
  return hashScheduledSendContent(approvalHash, row);
}

/**
 * Upgrade compatibility for envelopes scheduled under Slice 81 v1 (`v0.3.56`), where
 * `scheduled_content_hash` stored the raw `computeEnvelopeApprovalContentHash(...)`. Every
 * `sign.envelope.schedule_send` appends `send_scheduled` and every `sign.envelope.reminder_schedule_set`
 * appends `reminder_schedule_updated` to `ludy_sign.signing_event`, so a v1 schedule hash remains
 * valid iff no `reminder_schedule_updated` event occurred after the latest `send_scheduled` event.
 */
export async function legacyV1ScheduleRemindersUntouched(
  trx: CommandContext['trx'],
  orgId: string,
  envelopeId: string,
): Promise<boolean> {
  const latestScheduled = await trx
    .selectFrom('ludy_sign.signing_event')
    .select(['seq'])
    .where('org_id', '=', orgId)
    .where('envelope_id', '=', envelopeId)
    .where('event_type', '=', 'send_scheduled')
    .orderBy('seq', 'desc')
    .limit(1)
    .executeTakeFirst();
  if (!latestScheduled) return false;
  const reminderUpdatedAfter = await trx
    .selectFrom('ludy_sign.signing_event')
    .select(['id'])
    .where('org_id', '=', orgId)
    .where('envelope_id', '=', envelopeId)
    .where('event_type', '=', 'reminder_schedule_updated')
    .where('seq', '>', latestScheduled.seq)
    .limit(1)
    .executeTakeFirst();
  return !reminderUpdatedAfter;
}

/**
 * Pure check of a requested send time: at least SIGN_SCHEDULE_MIN_LEAD_MINUTES ahead, at most
 * SIGN_SCHEDULE_MAX_DAYS ahead, and before the envelope's expiry. Returns null when the time is valid.
 */
export function scheduleTimeError(
  sendAt: Date,
  now: Date,
  expiresAt: Date | string | null,
): SignScheduleTimeError | null {
  const at = sendAt.getTime();
  if (!Number.isFinite(at) || at < now.getTime() + SIGN_SCHEDULE_MIN_LEAD_MINUTES * MINUTE_MS) {
    return 'SIGN_SCHEDULE_TOO_SOON';
  }
  if (at > now.getTime() + SIGN_SCHEDULE_MAX_DAYS * DAY_MS) {
    return 'SIGN_SCHEDULE_TOO_FAR';
  }
  if (expiresAt !== null && at >= new Date(expiresAt).getTime()) {
    return 'SIGN_SCHEDULE_AFTER_EXPIRY';
  }
  return null;
}

/** True when a due schedule is too late to send (the worker was down or the app was off). */
export function isScheduleMissed(scheduledAt: Date, now: Date): boolean {
  return now.getTime() - scheduledAt.getTime() > SIGN_SCHEDULE_GRACE_HOURS * HOUR_MS;
}

const SCHEDULE_TIME_MESSAGES: Record<SignScheduleTimeError, string> = {
  SIGN_SCHEDULE_TOO_SOON: `The send time must be at least ${SIGN_SCHEDULE_MIN_LEAD_MINUTES} minutes from now`,
  SIGN_SCHEDULE_TOO_FAR: `The send time can be at most ${SIGN_SCHEDULE_MAX_DAYS} days from now`,
  SIGN_SCHEDULE_AFTER_EXPIRY: 'The send time must be before the envelope expires',
};

function requireUserActor(ctx: Pick<CommandContext, 'actor'>): string {
  if (ctx.actor.type !== 'user') {
    throw new DomainError('SIGN_FORBIDDEN', 403, 'Workspace user context required');
  }
  return ctx.actor.userId;
}

function isoOf(value: Date | string | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

async function lockScheduleRow(ctx: CommandContext, envelopeId: string) {
  const row = await ctx.trx
    .selectFrom('ludy_sign.envelope')
    .select([
      'id',
      'status',
      'source_kind',
      'source_id',
      'source_sha256',
      'created_by',
      'retained_org_visible',
      'retained_reader_ids',
      'inspect_status',
      'page_count',
      'expires_at',
      'version',
      'approval_status',
      'approval_round',
      'approval_content_hash',
      'auto_remind_cadence_enabled',
      'reminder_first_days',
      'reminder_repeat_days',
      'reminder_max_count',
      'reminder_custom_note',
      'scheduled_send_at',
      'scheduled_by',
      'scheduled_content_hash',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', envelopeId)
    .forUpdate()
    .executeTakeFirst();
  if (!row) throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
  assertCanAccessEnvelopeRow(ctx, row);
  // Same visibility as lockEnvelope: a minutes envelope the member cannot see is not found, not unsupported.
  await assertCanAccessMeetingMinutesEnvelopeRow(ctx, row);
  if (UNSCHEDULABLE_SOURCES.has(row.source_kind)) {
    throw new DomainError('SIGN_SCHEDULE_UNSUPPORTED_SOURCE', 409, 'This envelope cannot be scheduled; send it now instead');
  }
  if (row.status !== 'draft') {
    throw new DomainError('SIGN_ENVELOPE_NOT_DRAFT', 409, 'Only a draft envelope can be scheduled');
  }
  return row;
}

/**
 * The approval gates of the send path, checked up front so a member cannot schedule a draft that
 * would be refused. The sweep runs the same gates again inside sendDraftEnvelope at send time.
 * Returns the live content fingerprint.
 */
async function assertSendableApproval(
  ctx: CommandContext,
  row: { id: string; approval_status: string; approval_round: number; approval_content_hash: string | null },
): Promise<string> {
  if (row.approval_status === 'pending' || row.approval_status === 'changes_requested') {
    throw new DomainError('SIGN_APPROVAL_NOT_APPROVED', 409, 'Envelope must finish internal approval before it is scheduled');
  }
  if (row.approval_status === 'none') {
    const configuredStep = await ctx.trx
      .selectFrom('ludy_sign.envelope_approval_step')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', row.id)
      .where('round', '=', 0)
      .where('status', '=', 'configured')
      .limit(1)
      .executeTakeFirst();
    if (configuredStep) {
      throw new DomainError(
        'SIGN_APPROVAL_NOT_APPROVED',
        409,
        'Configured pre-send approvers must approve this envelope before it is scheduled',
      );
    }
  }
  const liveHash = await computeEnvelopeApprovalContentHash(ctx.trx, ctx.orgId, row.id);
  if (row.approval_status === 'approved' && row.approval_content_hash !== liveHash) {
    throw new DomainError(
      'SIGN_APPROVAL_STALE',
      409,
      'Envelope content changed after approval; re-request internal approval before scheduling',
    );
  }
  const threshold = await evaluateEnvelopeApprovalThreshold(
    ctx.trx,
    ctx.orgId,
    {
      id: row.id,
      approval_status: row.approval_status,
      approval_round: row.approval_round,
      approval_content_hash: row.approval_content_hash,
    },
    row.approval_status === 'approved' ? liveHash : undefined,
  );
  if (threshold.thresholdRequired && !threshold.ownerAdminApproved) {
    throw new DomainError(
      'SIGN_APPROVAL_THRESHOLD_REQUIRED',
      409,
      'Envelope contract value requires Owner or Admin approval before it is scheduled',
    );
  }
  return liveHash;
}

const envelopeScheduleSend = defineCommand({
  name: 'sign.envelope.schedule_send',
  input: zSignEnvelopeScheduleSendInput.omit({ idempotencyKey: true }),
  risk: 'R2',
  sideEffect: 'external',
  access: SIGN_WRITERS,
  target: (input) => ({ type: 'sign.envelope', id: input.envelopeId }),
  writes: [ENVELOPE_SCHEDULE_WRITE, SIGNING_EVENT_WRITE],
  handler: async (ctx, input): Promise<SignEnvelopeScheduleSendResult> => {
    const userId = requireUserActor(ctx);
    const row = await lockScheduleRow(ctx, input.envelopeId);
    if (input.expectedVersion !== undefined && row.version !== input.expectedVersion) {
      throw new DomainError('SIGN_VERSION_CONFLICT', 409, 'Envelope was modified concurrently', { version: row.version });
    }
    if (row.source_kind === 'crm_quote' && row.source_id) await assertQuoteDiscountApproved(ctx, row.source_id, userId);
    if (row.inspect_status !== 'passed' || row.page_count === null) {
      throw new DomainError('SIGN_DOCUMENT_NOT_INSPECTED', 409, 'Document must pass PDF inspection before it is scheduled');
    }
    const sendAt = new Date(input.sendAt);
    const timeError = scheduleTimeError(sendAt, ctx.now, row.expires_at);
    // Literal codes, so the SPA's kernel error wording check sees each one.
    if (timeError === 'SIGN_SCHEDULE_TOO_SOON') {
      throw new DomainError('SIGN_SCHEDULE_TOO_SOON', 422, SCHEDULE_TIME_MESSAGES[timeError]);
    }
    if (timeError === 'SIGN_SCHEDULE_TOO_FAR') {
      throw new DomainError('SIGN_SCHEDULE_TOO_FAR', 422, SCHEDULE_TIME_MESSAGES[timeError]);
    }
    if (timeError === 'SIGN_SCHEDULE_AFTER_EXPIRY') {
      throw new DomainError('SIGN_SCHEDULE_AFTER_EXPIRY', 422, SCHEDULE_TIME_MESSAGES[timeError]);
    }
    const activeSigner = await ctx.trx
      .selectFrom('ludy_sign.signer')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', row.id)
      .where('signer_role', '<>', 'cc')
      .limit(1)
      .executeTakeFirst();
    if (!activeSigner) {
      throw new DomainError('SIGN_NO_SIGNERS', 409, 'Envelope requires at least one signer or approver before it is scheduled');
    }
    const approvalHash = await assertSendableApproval(ctx, row);
    const contentHash = hashScheduledSendContent(approvalHash, row);

    const previous = isoOf(row.scheduled_send_at);
    const nextVersion = row.version + 1;
    await ctx.trx
      .updateTable('ludy_sign.envelope')
      .set({
        scheduled_send_at: sendAt,
        scheduled_by: userId,
        scheduled_content_hash: contentHash,
        version: nextVersion,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    const scheduledFor = sendAt.toISOString();
    const rescheduled = previous !== null;
    await appendSigningEvent(ctx.trx, {
      orgId: ctx.orgId,
      envelopeId: row.id,
      eventType: 'send_scheduled',
      actorType: 'user',
      actorId: userId,
      actorLabel: actorLabelOfCtx(ctx),
      documentSha256: row.source_sha256,
      payloadJson: { scheduledFor, previousScheduledFor: previous, rescheduled, version: nextVersion },
      occurredAt: ctx.now,
    });
    ctx.audit({ envelopeId: row.id, scheduledFor, rescheduled, version: nextVersion });
    return { envelopeId: row.id, scheduledSendAt: scheduledFor, rescheduled, version: nextVersion };
  },
});

const envelopeCancelScheduledSend = defineCommand({
  name: 'sign.envelope.cancel_scheduled_send',
  input: zSignEnvelopeCancelScheduledSendInput.omit({ idempotencyKey: true }),
  risk: 'R2',
  sideEffect: 'internal',
  access: SIGN_WRITERS,
  target: (input) => ({ type: 'sign.envelope', id: input.envelopeId }),
  writes: [ENVELOPE_SCHEDULE_WRITE, SIGNING_EVENT_WRITE],
  handler: async (ctx, input): Promise<SignEnvelopeCancelScheduledSendResult> => {
    const userId = requireUserActor(ctx);
    const row = await lockScheduleRow(ctx, input.envelopeId);
    if (input.expectedVersion !== undefined && row.version !== input.expectedVersion) {
      throw new DomainError('SIGN_VERSION_CONFLICT', 409, 'Envelope was modified concurrently', { version: row.version });
    }
    if (row.scheduled_send_at === null) {
      return { envelopeId: row.id, cancelled: false, version: row.version };
    }
    const nextVersion = row.version + 1;
    await ctx.trx
      .updateTable('ludy_sign.envelope')
      .set({
        scheduled_send_at: null,
        scheduled_by: null,
        scheduled_content_hash: null,
        version: nextVersion,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();
    const cancelledFor = isoOf(row.scheduled_send_at);
    await appendSigningEvent(ctx.trx, {
      orgId: ctx.orgId,
      envelopeId: row.id,
      eventType: 'send_schedule_cancelled',
      actorType: 'user',
      actorId: userId,
      actorLabel: actorLabelOfCtx(ctx),
      documentSha256: row.source_sha256,
      payloadJson: { scheduledFor: cancelledFor, version: nextVersion },
      occurredAt: ctx.now,
    });
    ctx.audit({ envelopeId: row.id, cancelledFor, version: nextVersion });
    return { envelopeId: row.id, cancelled: true, version: nextVersion };
  },
});

/** Whether the member who scheduled the send may still send this envelope (active writer with access). */
async function schedulerStillAllowed(
  ctx: CommandContext,
  userId: string,
  row: { source_kind: string; created_by: string },
): Promise<boolean> {
  const { rows } = await sql<{ user_id: string; role: 'owner' | 'admin' | 'member' }>`
    SELECT user_id, role
    FROM ludy_sign.active_member_roles_for_users(${ctx.orgId}::uuid, ${[userId]}::uuid[])
  `.execute(ctx.trx);
  const role = rows.find((r) => r.user_id === userId)?.role ?? null;
  if (role !== 'owner' && role !== 'admin' && role !== 'member') return false;
  return canAccessEnvelopeRow(
    { actor: { type: 'user', userId, aal: 'aal1' }, role },
    { source_kind: row.source_kind, created_by: row.created_by },
  );
}

/** Cap on the owners and admins told about one failed schedule when no closer member can be. */
const FAILURE_FALLBACK_RECIPIENTS_MAX = 20;

/**
 * Who is told that a scheduled send did not go out: the member who scheduled it while still allowed;
 * else the envelope's creator when that is someone else and still allowed; else the active owners and
 * admins who can see the envelope. Nobody who cannot see the envelope is told, so no title leaks.
 */
export async function scheduledSendFailureRecipients(
  ctx: CommandContext,
  scheduledBy: string | null,
  row: { source_kind: string; created_by: string },
): Promise<string[]> {
  if (scheduledBy !== null && (await schedulerStillAllowed(ctx, scheduledBy, row))) return [scheduledBy];
  if (row.created_by !== scheduledBy && (await schedulerStillAllowed(ctx, row.created_by, row))) {
    return [row.created_by];
  }
  const admins = await ctx.trx
    .selectFrom('ludy_kernel.tenant_member')
    .select(['user_id'])
    .where('org_id', '=', ctx.orgId)
    .where('role', 'in', ['owner', 'admin'])
    .orderBy('user_id', 'asc')
    .limit(FAILURE_FALLBACK_RECIPIENTS_MAX)
    .execute();
  const candidates = admins.map((a) => a.user_id).filter((id) => id !== scheduledBy);
  if (candidates.length === 0) return [];
  const { rows } = await sql<{ user_id: string; role: 'owner' | 'admin' | 'member' | 'viewer' }>`
    SELECT user_id, role
    FROM ludy_sign.active_member_roles_for_users(${ctx.orgId}::uuid, ${candidates}::uuid[])
  `.execute(ctx.trx);
  const recipients: string[] = [];
  for (const r of rows) {
    if (r.role !== 'owner' && r.role !== 'admin') continue;
    const allowed = canAccessEnvelopeRow(
      { actor: { type: 'user', userId: r.user_id, aal: 'aal1' }, role: r.role },
      { source_kind: row.source_kind, created_by: row.created_by },
    );
    if (allowed) recipients.push(r.user_id);
  }
  return recipients.sort();
}

const envelopeScheduledSendRun = defineCommand({
  name: 'sign.envelope.scheduled_send_run',
  input: zSignEnvelopeScheduledSendRunInput,
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  target: (input) => ({ type: 'sign.envelope', id: input.envelopeId }),
  writes: [
    ENVELOPE_SCHEDULED_SEND_WRITE,
    tableWrite(signManifest.tables, 'ludy_sign', 'signer', ['status', 'updated_at']),
    SIGNING_TOKEN_WRITE,
    SIGNING_OTP_INVALIDATE_WRITE,
    SIGNING_EVENT_WRITE,
    MAIL_MESSAGE_WRITE,
    WEBHOOK_DELIVERY_ENQUEUE_WRITE,
    ENVELOPE_DEPOSIT_FREEZE_WRITE,
  ],
  handler: async (ctx, input): Promise<SignEnvelopeScheduledSendRunResult> => {
    assertSystemCommand(ctx);
    const sweepNow = resolveScheduledSendNow(ctx.now);
    // SKIP LOCKED: a second sweep (or a member acting on the row right now) never waits or sends twice.
    const row = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select([
        'id',
        'title',
        'subject',
        'status',
        'source_kind',
        'source_id',
        'created_by',
        'routing_mode',
        'inspect_status',
        'page_count',
        'expires_at',
        'source_sha256',
        'version',
        'auto_remind_cadence_enabled',
        'reminder_first_days',
        'reminder_repeat_days',
        'reminder_max_count',
        'reminder_custom_note',
        'scheduled_send_at',
        'scheduled_by',
        'scheduled_content_hash',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .forUpdate()
      .skipLocked()
      .executeTakeFirst();
    const skipped: SignEnvelopeScheduledSendRunResult = { envelopeId: input.envelopeId, status: 'skipped' };
    if (!row || row.status !== 'draft' || row.scheduled_send_at === null || row.scheduled_by === null) {
      return skipped;
    }
    const scheduledAt = new Date(row.scheduled_send_at);
    if (scheduledAt.getTime() > sweepNow.getTime()) return skipped;
    if (isScheduleMissed(scheduledAt, sweepNow)) {
      throw new DomainError('SIGN_SCHEDULE_MISSED', 409, 'The scheduled send time passed too long ago');
    }
    if (UNSCHEDULABLE_SOURCES.has(row.source_kind)) {
      throw new DomainError('SIGN_SEND_REJECTED', 409, 'This envelope cannot be sent on a schedule');
    }
    const scheduledBy = row.scheduled_by;
    if (!(await schedulerStillAllowed(ctx, scheduledBy, row))) {
      throw new DomainError('SIGN_SCHEDULE_SENDER_INVALID', 409, 'The member who scheduled this send can no longer send it');
    }
    const liveApprovalHash = await computeEnvelopeApprovalContentHash(ctx.trx, ctx.orgId, row.id);
    const liveHash = hashScheduledSendContent(liveApprovalHash, row);
    if (row.scheduled_content_hash !== liveHash) {
      const legacyV1Valid =
        row.scheduled_content_hash === liveApprovalHash &&
        (await legacyV1ScheduleRemindersUntouched(ctx.trx, ctx.orgId, row.id));
      if (!legacyV1Valid) {
        throw new DomainError('SIGN_SCHEDULE_CONTENT_CHANGED', 409, 'The envelope changed after the send was scheduled');
      }
    }

    // Clear the schedule in the same transaction as the send: a commit means sent and unscheduled together.
    await ctx.trx
      .updateTable('ludy_sign.envelope')
      .set({ scheduled_send_at: null, scheduled_by: null, scheduled_content_hash: null })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    const signers = await ctx.trx
      .selectFrom('ludy_sign.signer')
      .select(['id', 'routing_order', 'signer_role', 'role_label', 'email', 'delivery_mode', 'user_id', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', row.id)
      .forUpdate()
      .execute();
    const fields = await ctx.trx
      .selectFrom('ludy_sign.field')
      .select(['id', 'document_id', 'signer_id', 'field_key', 'field_type', 'page_number', 'condition_json', 'formula_json'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', row.id)
      .forShare()
      .execute();

    const scheduledFor = scheduledAt.toISOString();
    const sent = await sendDraftEnvelope(ctx, {
      envelope: row,
      signers,
      fields,
      userId: scheduledBy,
      actorType: 'system',
      actorId: null,
      // No raw signing link is returned to anyone from a background send; the sender creates links later.
      skipLinkTokenMint: true,
      extraEventPayload: { scheduledSend: true, scheduledBy, scheduledFor },
    });
    ctx.audit({ envelopeId: row.id, scheduledFor, scheduledBy, version: sent.version });
    return { envelopeId: row.id, status: 'sent' };
  },
});

const envelopeScheduledSendFail = defineCommand({
  name: 'sign.envelope.scheduled_send_fail',
  input: zSignEnvelopeScheduledSendFailInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'sign.envelope', id: input.envelopeId }),
  writes: [
    ENVELOPE_SCHEDULE_CLEAR_WRITE,
    SIGNING_EVENT_WRITE,
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'notification', [
      'org_id', 'id', 'user_id', 'kind', 'dedupe_key', 'event_id', 'subject_type', 'subject_id', 'detail', 'created_at',
    ]),
  ],
  handler: async (ctx, input): Promise<SignEnvelopeScheduledSendFailResult> => {
    assertSystemCommand(ctx);
    const skipped: SignEnvelopeScheduledSendFailResult = { envelopeId: input.envelopeId, status: 'skipped' };
    const row = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select(['id', 'status', 'source_kind', 'created_by', 'source_sha256', 'scheduled_send_at', 'scheduled_by'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .forUpdate()
      .executeTakeFirst();
    // Only the exact schedule that failed is cleared: a member who changed the time meanwhile keeps the new one.
    if (
      !row ||
      row.status !== 'draft' ||
      row.scheduled_send_at === null ||
      new Date(row.scheduled_send_at).getTime() !== new Date(input.scheduledSendAt).getTime()
    ) {
      return skipped;
    }
    const scheduledBy = row.scheduled_by;
    await ctx.trx
      .updateTable('ludy_sign.envelope')
      .set({ scheduled_send_at: null, scheduled_by: null, scheduled_content_hash: null })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();
    const scheduledFor = new Date(input.scheduledSendAt).toISOString();
    await appendSigningEvent(ctx.trx, {
      orgId: ctx.orgId,
      envelopeId: row.id,
      eventType: 'scheduled_send_failed',
      actorType: 'system',
      actorId: null,
      actorLabel: actorLabelOfCtx(ctx),
      documentSha256: row.source_sha256,
      payloadJson: { errorCode: input.errorCode, scheduledFor },
      occurredAt: ctx.now,
    });
    let notified = 0;
    const recipients = await scheduledSendFailureRecipients(ctx, scheduledBy, row);
    if (recipients.length > 0) {
      notified = await notifyMembers(ctx, {
        kind: SIGN_SCHEDULED_SEND_FAILED_KIND,
        users: recipients,
        key: `sign_scheduled_send_failed:${row.id}:${scheduledFor}`,
        subject: { type: 'sign.envelope', id: row.id },
        detail: { code: input.errorCode, scheduledFor },
      });
    }
    ctx.audit({ envelopeId: row.id, errorCode: input.errorCode, scheduledFor, notified });
    return { envelopeId: row.id, status: 'failed' };
  },
});

export const signScheduledSendCommands: SignCommandList = [
  envelopeScheduleSend,
  envelopeCancelScheduledSend,
  envelopeScheduledSendRun,
  envelopeScheduledSendFail,
];
