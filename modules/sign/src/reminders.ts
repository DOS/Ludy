// SPDX-License-Identifier: AGPL-3.0-only
// eSign Slice 11a (#6519, Refs #3318): org-level default auto-reminder cadence settings and per-envelope schedule.
// Owners and admins configure defaults via sign.reminder_settings.{save,reset}; all active org members read via
// sign.reminder_settings.get (agents denied). Envelope creator, owner, or admin configures per-envelope schedule
// on draft, sent, or in_progress envelopes via sign.envelope.reminder_schedule_set.
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { Database, MemberRole } from '@ludy/db';
import {
  SIGN_REMINDER_FIRST_DAYS_MAX,
  SIGN_REMINDER_FIRST_DAYS_MIN,
  SIGN_REMINDER_MAX_COUNT_MAX,
  SIGN_REMINDER_MAX_COUNT_MIN,
  SIGN_REMINDER_NOTE_MAX,
  SIGN_REMINDER_REPEAT_DAYS_MAX,
  SIGN_REMINDER_REPEAT_DAYS_MIN,
  tableWrite,
  zId,
  zSignReminderSettingsResetInput,
  zSignReminderSettingsSaveInput,
  type SignEnvelopeReminderScheduleSetResult,
  type SignReminderSettings,
  type SignReminderSettingsGetResult,
  type SignReminderSettingsResetResult,
  type SignReminderSettingsSaveResult,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { appendSigningEvent } from './events.ts';
import { assertCanAccessEnvelopeRow } from './hr-visibility.ts';
import { signManifest } from './manifest.ts';
import { assertCanActOnMeetingMinutesEnvelope } from './meeting-visibility.ts';
import { SIGNING_EVENT_WRITE, SIGN_READERS, SIGN_WRITERS } from './shared.ts';

const REMINDER_ADMIN_ROLES: readonly MemberRole[] = ['owner', 'admin'];
const DEFAULT_FIRST_REMINDER_DAYS = 3;
const DEFAULT_REPEAT_EVERY_DAYS = 3;
const DEFAULT_MAX_REMINDERS = 3;

export const DEFAULT_SIGN_REMINDER_SETTINGS: SignReminderSettings = {
  autoRemindEnabled: false,
  firstReminderDays: DEFAULT_FIRST_REMINDER_DAYS,
  repeatEveryDays: DEFAULT_REPEAT_EVERY_DAYS,
  maxReminders: DEFAULT_MAX_REMINDERS,
  defaultReminderNote: null,
  version: 0,
  updatedAt: null,
};

export interface EnvelopeReminderCadenceDefaults {
  auto_remind_cadence_enabled: boolean;
  reminder_first_days: number;
  reminder_repeat_days: number;
  reminder_max_count: number;
  reminder_custom_note: string | null;
}

const DEFAULT_ENVELOPE_CADENCE: EnvelopeReminderCadenceDefaults = {
  auto_remind_cadence_enabled: false,
  reminder_first_days: DEFAULT_FIRST_REMINDER_DAYS,
  reminder_repeat_days: DEFAULT_REPEAT_EVERY_DAYS,
  reminder_max_count: DEFAULT_MAX_REMINDERS,
  reminder_custom_note: null,
};

const SIGN_REMINDER_SETTINGS_WRITE = tableWrite(signManifest.tables, 'ludy_sign', 'reminder_settings', [
  'org_id',
  'auto_remind_enabled',
  'first_reminder_days',
  'repeat_every_days',
  'max_reminders',
  'default_reminder_note',
  'version',
  'updated_by',
  'created_at',
  'updated_at',
]);

const SIGN_REMINDER_SETTINGS_DELETE_WRITE = tableWrite(signManifest.tables, 'ludy_sign', 'reminder_settings', ['org_id']);

const ENVELOPE_REMINDER_SCHEDULE_WRITE = tableWrite(signManifest.tables, 'ludy_sign', 'envelope', [
  'auto_remind_cadence_enabled',
  'reminder_first_days',
  'reminder_repeat_days',
  'reminder_max_count',
  'reminder_custom_note',
  'version',
  'updated_at',
]);

function requireUserActor(ctx: Pick<CommandContext, 'actor'>): string {
  if (ctx.actor.type !== 'user') {
    throw new DomainError('SIGN_FORBIDDEN', 403, 'Workspace user context required');
  }
  return ctx.actor.userId;
}

function assertNonAgentReader(ctx: Pick<QueryContext, 'actor'>): void {
  if (ctx.actor.type !== 'user' && ctx.actor.type !== 'system') {
    throw new DomainError('SIGN_FORBIDDEN', 403, 'Workspace user or system context required');
  }
}

function actorLabelOf(ctx: CommandContext): string {
  if (ctx.actor.type === 'user') return `user:${ctx.actor.userId}`;
  if (ctx.actor.type === 'agent') return `agent:${ctx.actor.agentId}`;
  return `system:${ctx.actor.component}`;
}

/**
 * Normalizes NFC, strips bidi/format and control characters, collapses whitespace to single spaces,
 * and enforces the maximum character length. Returns null when empty.
 */
export function normalizeSignReminderText(raw: string | null | undefined, max: number, label: string): string | null {
  if (raw === null || raw === undefined) return null;
  const cleaned = raw
    .normalize('NFC')
    .replace(/\p{Cf}+/gu, '')
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (cleaned.length === 0) return null;
  if (cleaned.length > max) {
    throw new DomainError('SIGN_REMINDER_NOTE_TOO_LONG', 422, `${label} must be at most ${max} characters`);
  }
  return cleaned;
}

function toReminderSettings(row: {
  auto_remind_enabled: boolean;
  first_reminder_days: number;
  repeat_every_days: number;
  max_reminders: number;
  default_reminder_note: string | null;
  version: number;
  updated_at: Date | string;
}): SignReminderSettings {
  return {
    autoRemindEnabled: row.auto_remind_enabled,
    firstReminderDays: row.first_reminder_days,
    repeatEveryDays: row.repeat_every_days,
    maxReminders: row.max_reminders,
    defaultReminderNote: row.default_reminder_note,
    version: row.version,
    updatedAt: (row.updated_at instanceof Date ? row.updated_at : new Date(row.updated_at)).toISOString(),
  };
}

/**
 * Reads org reminder defaults to apply when creating or instantiating a new envelope.
 * Only inherits cadence settings when auto_remind_enabled is true; otherwise returns disabled defaults.
 */
export async function readOrgReminderDefaults(
  trx: Transaction<Database>,
  orgId: string,
): Promise<EnvelopeReminderCadenceDefaults> {
  const row = await trx
    .selectFrom('ludy_sign.reminder_settings')
    .select([
      'auto_remind_enabled',
      'first_reminder_days',
      'repeat_every_days',
      'max_reminders',
      'default_reminder_note',
    ])
    .where('org_id', '=', orgId)
    .orderBy('created_at')
    .orderBy('id')
    .executeTakeFirst();
  if (!row || !row.auto_remind_enabled) {
    return { ...DEFAULT_ENVELOPE_CADENCE };
  }
  return {
    auto_remind_cadence_enabled: true,
    reminder_first_days: row.first_reminder_days,
    reminder_repeat_days: row.repeat_every_days,
    reminder_max_count: row.max_reminders,
    reminder_custom_note: row.default_reminder_note,
  };
}

export const signReminderSettingsGet = defineQuery({
  name: 'sign.reminder_settings.get',
  input: z.strictObject({}),
  access: SIGN_READERS,
  handler: async (ctx): Promise<SignReminderSettingsGetResult> => {
    assertNonAgentReader(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_sign.reminder_settings')
      .select([
        'auto_remind_enabled',
        'first_reminder_days',
        'repeat_every_days',
        'max_reminders',
        'default_reminder_note',
        'version',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .orderBy('created_at')
      .orderBy('id')
      .executeTakeFirst();
    if (!row) {
      return { configured: false, settings: { ...DEFAULT_SIGN_REMINDER_SETTINGS } };
    }
    return { configured: true, settings: toReminderSettings(row) };
  },
});

export const signReminderSettingsSave = defineCommand({
  name: 'sign.reminder_settings.save',
  input: zSignReminderSettingsSaveInput.omit({ idempotencyKey: true }),
  risk: 'R2',
  sideEffect: 'external',
  access: REMINDER_ADMIN_ROLES,
  writes: [SIGN_REMINDER_SETTINGS_WRITE],
  handler: async (ctx, input): Promise<SignReminderSettingsSaveResult> => {
    const userId = requireUserActor(ctx);
    const defaultNote = normalizeSignReminderText(
      input.defaultReminderNote,
      SIGN_REMINDER_NOTE_MAX,
      'Default reminder note',
    );

    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_sign.reminder_settings:${ctx.orgId}`}, 0))`.execute(
      ctx.trx,
    );

    const existing = await ctx.trx
      .selectFrom('ludy_sign.reminder_settings')
      .select(['id', 'version'])
      .where('org_id', '=', ctx.orgId)
      .forUpdate()
      .executeTakeFirst();

    const nextVersion = existing ? existing.version + 1 : 1;
    const saved = existing
      ? await ctx.trx
          .updateTable('ludy_sign.reminder_settings')
          .set({
            auto_remind_enabled: input.autoRemindEnabled,
            first_reminder_days: input.firstReminderDays,
            repeat_every_days: input.repeatEveryDays,
            max_reminders: input.maxReminders,
            default_reminder_note: defaultNote,
            version: nextVersion,
            updated_by: userId,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existing.id)
          .returning([
            'auto_remind_enabled',
            'first_reminder_days',
            'repeat_every_days',
            'max_reminders',
            'default_reminder_note',
            'version',
            'updated_at',
          ])
          .executeTakeFirstOrThrow()
      : await ctx.trx
          .insertInto('ludy_sign.reminder_settings')
          .values({
            org_id: ctx.orgId,
            auto_remind_enabled: input.autoRemindEnabled,
            first_reminder_days: input.firstReminderDays,
            repeat_every_days: input.repeatEveryDays,
            max_reminders: input.maxReminders,
            default_reminder_note: defaultNote,
            version: 1,
            updated_by: userId,
            created_at: ctx.now,
            updated_at: ctx.now,
          })
          .returning([
            'auto_remind_enabled',
            'first_reminder_days',
            'repeat_every_days',
            'max_reminders',
            'default_reminder_note',
            'version',
            'updated_at',
          ])
          .executeTakeFirstOrThrow();

    // Never persist free-text note content in the append-only audit log.
    ctx.audit({
      autoRemindEnabled: saved.auto_remind_enabled,
      firstReminderDays: saved.first_reminder_days,
      repeatEveryDays: saved.repeat_every_days,
      maxReminders: saved.max_reminders,
      hasDefaultNote: saved.default_reminder_note !== null,
      version: saved.version,
    });

    return { configured: true, settings: toReminderSettings(saved) };
  },
});

export const signReminderSettingsReset = defineCommand({
  name: 'sign.reminder_settings.reset',
  input: zSignReminderSettingsResetInput.omit({ idempotencyKey: true }),
  risk: 'R2',
  sideEffect: 'external',
  access: REMINDER_ADMIN_ROLES,
  writes: [SIGN_REMINDER_SETTINGS_DELETE_WRITE],
  handler: async (ctx): Promise<SignReminderSettingsResetResult> => {
    requireUserActor(ctx);
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_sign.reminder_settings:${ctx.orgId}`}, 0))`.execute(
      ctx.trx,
    );
    const deleted = await ctx.trx
      .deleteFrom('ludy_sign.reminder_settings')
      .where('org_id', '=', ctx.orgId)
      .returning(['id'])
      .execute();
    const removed = deleted.length > 0;
    ctx.audit({ removed });
    return { reset: true, removed, settings: { ...DEFAULT_SIGN_REMINDER_SETTINGS } };
  },
});

const zEnvelopeReminderScheduleSet = z.strictObject({
  envelopeId: zId,
  autoRemindCadenceEnabled: z.boolean(),
  reminderFirstDays: z.number().int().min(SIGN_REMINDER_FIRST_DAYS_MIN).max(SIGN_REMINDER_FIRST_DAYS_MAX),
  reminderRepeatDays: z.number().int().min(SIGN_REMINDER_REPEAT_DAYS_MIN).max(SIGN_REMINDER_REPEAT_DAYS_MAX),
  reminderMaxCount: z.number().int().min(SIGN_REMINDER_MAX_COUNT_MIN).max(SIGN_REMINDER_MAX_COUNT_MAX),
  reminderCustomNote: z.string().max(SIGN_REMINDER_NOTE_MAX * 2).nullable().optional(),
  expectedVersion: z.number().int().positive().optional(),
});

export const envelopeReminderScheduleSet = defineCommand({
  name: 'sign.envelope.reminder_schedule_set',
  input: zEnvelopeReminderScheduleSet,
  risk: 'R2',
  sideEffect: 'external',
  access: SIGN_WRITERS,
  target: (input) => ({ type: 'sign.envelope', id: input.envelopeId }),
  writes: [ENVELOPE_REMINDER_SCHEDULE_WRITE, SIGNING_EVENT_WRITE],
  handler: async (ctx, input): Promise<SignEnvelopeReminderScheduleSetResult> => {
    const userId = requireUserActor(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select([
        'id',
        'status',
        'source_kind',
        'source_id',
        'source_sha256',
        'created_by',
        'version',
        'retained_org_visible',
        'retained_reader_ids',
        'auto_remind_cadence_enabled',
        'reminder_first_days',
        'reminder_repeat_days',
        'reminder_max_count',
        'reminder_custom_note',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .forUpdate()
      .executeTakeFirst();
    if (!row) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    }
    assertCanAccessEnvelopeRow(ctx, row);
    await assertCanActOnMeetingMinutesEnvelope(ctx, row, userId);

    if (row.created_by !== userId && ctx.role !== 'owner' && ctx.role !== 'admin') {
      throw new DomainError(
        'SIGN_FORBIDDEN',
        403,
        'Only the envelope creator, owner, or admin can configure the reminder schedule',
      );
    }
    if (row.status !== 'draft' && row.status !== 'sent' && row.status !== 'in_progress') {
      throw new DomainError(
        'SIGN_ENVELOPE_NOT_ACTIVE',
        409,
        'Reminder schedule can only be updated on draft or active envelopes',
      );
    }
    if (input.expectedVersion !== undefined && row.version !== input.expectedVersion) {
      throw new DomainError('SIGN_VERSION_CONFLICT', 409, 'Envelope was modified concurrently', {
        version: row.version,
      });
    }

    const nextCustomNote =
      input.reminderCustomNote === undefined
        ? row.reminder_custom_note
        : normalizeSignReminderText(input.reminderCustomNote, SIGN_REMINDER_NOTE_MAX, 'Reminder custom note');

    const nextVersion = row.version + 1;
    const updated = await ctx.trx
      .updateTable('ludy_sign.envelope')
      .set({
        auto_remind_cadence_enabled: input.autoRemindCadenceEnabled,
        reminder_first_days: input.reminderFirstDays,
        reminder_repeat_days: input.reminderRepeatDays,
        reminder_max_count: input.reminderMaxCount,
        reminder_custom_note: nextCustomNote,
        version: nextVersion,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .returning([
        'auto_remind_cadence_enabled',
        'reminder_first_days',
        'reminder_repeat_days',
        'reminder_max_count',
        'reminder_custom_note',
        'version',
      ])
      .executeTakeFirstOrThrow();

    const hasCustomNote = updated.reminder_custom_note !== null;
    await appendSigningEvent(ctx.trx, {
      orgId: ctx.orgId,
      envelopeId: row.id,
      eventType: 'reminder_schedule_updated',
      actorType: 'user',
      actorId: userId,
      actorLabel: actorLabelOf(ctx),
      documentSha256: row.source_sha256,
      payloadJson: {
        autoRemindCadenceEnabled: updated.auto_remind_cadence_enabled,
        reminderFirstDays: updated.reminder_first_days,
        reminderRepeatDays: updated.reminder_repeat_days,
        reminderMaxCount: updated.reminder_max_count,
        hasCustomNote,
        version: updated.version,
      },
      occurredAt: ctx.now,
    });

    ctx.audit({
      envelopeId: row.id,
      autoRemindCadenceEnabled: updated.auto_remind_cadence_enabled,
      reminderFirstDays: updated.reminder_first_days,
      reminderRepeatDays: updated.reminder_repeat_days,
      reminderMaxCount: updated.reminder_max_count,
      hasCustomNote,
      version: updated.version,
    });

    return {
      envelopeId: row.id,
      autoRemindCadenceEnabled: updated.auto_remind_cadence_enabled,
      reminderFirstDays: updated.reminder_first_days,
      reminderRepeatDays: updated.reminder_repeat_days,
      reminderMaxCount: updated.reminder_max_count,
      reminderCustomNote: updated.reminder_custom_note,
      version: updated.version,
    };
  },
});

export const signReminderCommands = [signReminderSettingsSave, signReminderSettingsReset, envelopeReminderScheduleSet];
export const signReminderQueries = [signReminderSettingsGet];
