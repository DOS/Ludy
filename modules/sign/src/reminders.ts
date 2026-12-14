// SPDX-License-Identifier: AGPL-3.0-only
// eSign Slice 11a (#6519, Refs #3318): org-level default auto-reminder cadence settings and per-envelope schedule.
// Owners and admins configure defaults via sign.reminder_settings.{save,reset}; all active org members read via
// sign.reminder_settings.get (agents denied). Envelope creator, owner, or admin configures per-envelope schedule
// on draft, sent, or in_progress envelopes via sign.envelope.reminder_schedule_set.
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import { Decimal } from '@ludy/l10n-vn';
import type { Database, MemberRole } from '@ludy/db';
import {
  SIGN_REMINDER_FIRST_DAYS_MAX,
  SIGN_REMINDER_FIRST_DAYS_MIN,
  SIGN_REMINDER_MAX_COUNT_MAX,
  SIGN_REMINDER_MAX_COUNT_MIN,
  SIGN_REMINDER_NOTE_MAX,
  SIGN_REMINDER_REPEAT_DAYS_MAX,
  SIGN_REMINDER_REPEAT_DAYS_MIN,
  SIGN_REMINDER_TEMPLATE_BODY_MAX,
  SIGN_REMINDER_TEMPLATE_CATEGORIES,
  SIGN_REMINDER_TEMPLATE_SUBJECT_MAX,
  SIGN_REMINDER_TEMPLATE_ZALO_MAX,
  tableWrite,
  zId,
  zSignEnvelopeExtendExpiryInput,
  zSignReminderSettingsResetInput,
  zSignReminderSettingsSaveInput,
  type SignEnvelopeExtendExpiryResult,
  type SignEnvelopeReminderScheduleSetResult,
  type SignReminderSettings,
  type SignReminderSettingsGetResult,
  type SignReminderSettingsResetResult,
  type SignReminderSettingsSaveResult,
  type SignReminderTemplateEntry,
  type SignReminderTemplatesMap,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { appendSigningEvent } from './events.ts';
import { trimDepositDecimalString } from './deposit.ts';
import { assertCanAccessEnvelopeRow } from './hr-visibility.ts';
import { signManifest } from './manifest.ts';
import { assertCanActOnMeetingMinutesEnvelope } from './meeting-visibility.ts';
import { SIGNING_EVENT_WRITE, SIGN_READERS, SIGN_WRITERS, assertValidEnvelopeExpiry, type SignCommandList, type SignQueryList } from './shared.ts';

const REMINDER_ADMIN_ROLES: readonly MemberRole[] = ['owner', 'admin'];
const MAX_APPROVAL_THRESHOLD_VND = new Decimal('999999999999999999');
const DEFAULT_FIRST_REMINDER_DAYS = 3;
const DEFAULT_REPEAT_EVERY_DAYS = 3;
const DEFAULT_MAX_REMINDERS = 3;
const DAY_MS = 86_400_000;

export const DEFAULT_SIGN_REMINDER_SETTINGS: SignReminderSettings = {
  autoRemindEnabled: false,
  firstReminderDays: DEFAULT_FIRST_REMINDER_DAYS,
  repeatEveryDays: DEFAULT_REPEAT_EVERY_DAYS,
  maxReminders: DEFAULT_MAX_REMINDERS,
  defaultReminderNote: null,
  defaultExpiryDays: null,
  autoRemindBeforeExpiryDefault: true,
  zaloRemindEnabled: true,
  approvalThresholdEnabled: false,
  approvalThresholdVnd: null,
  reminderTemplates: {},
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

export interface OrgReminderDefaults extends EnvelopeReminderCadenceDefaults {
  default_expiry_days: number | null;
  auto_remind_before_expiry_default: boolean;
  zalo_remind_enabled: boolean;
}

const DEFAULT_ENVELOPE_CADENCE: EnvelopeReminderCadenceDefaults = {
  auto_remind_cadence_enabled: false,
  reminder_first_days: DEFAULT_FIRST_REMINDER_DAYS,
  reminder_repeat_days: DEFAULT_REPEAT_EVERY_DAYS,
  reminder_max_count: DEFAULT_MAX_REMINDERS,
  reminder_custom_note: null,
};

const DEFAULT_ORG_REMINDER_DEFAULTS: OrgReminderDefaults = {
  ...DEFAULT_ENVELOPE_CADENCE,
  default_expiry_days: null,
  auto_remind_before_expiry_default: true,
  zalo_remind_enabled: true,
};

export function envelopeCadenceColumnsOf(defaults: EnvelopeReminderCadenceDefaults): EnvelopeReminderCadenceDefaults {
  return {
    auto_remind_cadence_enabled: defaults.auto_remind_cadence_enabled,
    reminder_first_days: defaults.reminder_first_days,
    reminder_repeat_days: defaults.reminder_repeat_days,
    reminder_max_count: defaults.reminder_max_count,
    reminder_custom_note: defaults.reminder_custom_note,
  };
}

export function resolveDefaultEnvelopeExpiry(
  inputExpiresAt: string | null | undefined,
  defaultExpiryDays: number | null,
  now: Date,
): Date | null {
  if (inputExpiresAt !== undefined) {
    return inputExpiresAt === null ? null : new Date(inputExpiresAt);
  }
  if (defaultExpiryDays !== null) {
    return new Date(now.getTime() + defaultExpiryDays * DAY_MS);
  }
  return null;
}

const SIGN_REMINDER_SETTINGS_WRITE = tableWrite(signManifest.tables, 'ludy_sign', 'reminder_settings', [
  'org_id',
  'auto_remind_enabled',
  'first_reminder_days',
  'repeat_every_days',
  'max_reminders',
  'default_reminder_note',
  'default_expiry_days',
  'auto_remind_before_expiry_default',
  'zalo_remind_enabled',
  'approval_threshold_enabled',
  'approval_threshold_vnd',
  'reminder_templates_json',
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

const ENVELOPE_EXTEND_EXPIRY_WRITE = tableWrite(signManifest.tables, 'ludy_sign', 'envelope', [
  'expires_at',
  'auto_remind_before_expiry',
  'version',
  'updated_at',
]);

const SIGNER_PRE_EXPIRY_RESET_WRITE = tableWrite(signManifest.tables, 'ludy_sign', 'signer', [
  'pre_expiry_reminded_at',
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

/**
 * Normalizes NFC, preserves intentional line breaks while stripping bidi/format and control characters,
 * and enforces the maximum character length. Returns null when empty.
 */
function normalizeSignReminderMultilineText(
  raw: string | null | undefined,
  max: number,
  label: string,
): string | null {
  if (raw === null || raw === undefined) return null;
  const cleaned = raw
    .normalize('NFC')
    .replace(/\r\n?/gu, '\n')
    .replace(/\p{Cf}+/gu, '')
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, (ch) => (ch === '\n' ? '\n' : ' '))
    .split('\n')
    .map((line) => line.replace(/[^\S\n]+/gu, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
  if (cleaned.length === 0) return null;
  if (cleaned.length > max) {
    throw new DomainError('SIGN_REMINDER_NOTE_TOO_LONG', 422, `${label} must be at most ${max} characters`);
  }
  return cleaned;
}

function normalizeSignReminderTemplates(raw: SignReminderTemplatesMap | undefined): SignReminderTemplatesMap {
  if (!raw) return {};
  const result: SignReminderTemplatesMap = {};
  for (const category of SIGN_REMINDER_TEMPLATE_CATEGORIES) {
    const entry = raw[category];
    if (!entry) continue;
    const emailSubject = normalizeSignReminderText(
      entry.emailSubject,
      SIGN_REMINDER_TEMPLATE_SUBJECT_MAX,
      `Reminder template (${category}) email subject`,
    );
    const emailBody = normalizeSignReminderMultilineText(
      entry.emailBody,
      SIGN_REMINDER_TEMPLATE_BODY_MAX,
      `Reminder template (${category}) email body`,
    );
    const zaloMessage = normalizeSignReminderMultilineText(
      entry.zaloMessage,
      SIGN_REMINDER_TEMPLATE_ZALO_MAX,
      `Reminder template (${category}) Zalo message`,
    );
    if (emailSubject !== null || emailBody !== null || zaloMessage !== null) {
      const cleanedEntry: SignReminderTemplateEntry = {
        ...(emailSubject !== null ? { emailSubject } : {}),
        ...(emailBody !== null ? { emailBody } : {}),
        ...(zaloMessage !== null ? { zaloMessage } : {}),
      };
      result[category] = cleanedEntry;
    }
  }
  return result;
}

function parseStoredReminderTemplates(raw: unknown): SignReminderTemplatesMap {
  let obj: unknown = raw;
  if (typeof obj === 'string') {
    try {
      obj = JSON.parse(obj);
    } catch {
      return {};
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return {};
  }
  const record = obj as Record<string, unknown>;
  const result: SignReminderTemplatesMap = {};
  for (const category of SIGN_REMINDER_TEMPLATE_CATEGORIES) {
    const rawEntry = record[category];
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue;
    const entryObj = rawEntry as Record<string, unknown>;
    const emailSubject =
      typeof entryObj.emailSubject === 'string' && entryObj.emailSubject.length > 0
        ? entryObj.emailSubject
        : undefined;
    const emailBody =
      typeof entryObj.emailBody === 'string' && entryObj.emailBody.length > 0
        ? entryObj.emailBody
        : undefined;
    const zaloMessage =
      typeof entryObj.zaloMessage === 'string' && entryObj.zaloMessage.length > 0
        ? entryObj.zaloMessage
        : undefined;
    if (emailSubject !== undefined || emailBody !== undefined || zaloMessage !== undefined) {
      result[category] = {
        ...(emailSubject !== undefined ? { emailSubject } : {}),
        ...(emailBody !== undefined ? { emailBody } : {}),
        ...(zaloMessage !== undefined ? { zaloMessage } : {}),
      };
    }
  }
  return result;
}

function parseApprovalThresholdVnd(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (!/^\d+$/.test(trimmed)) {
    throw new DomainError('VALIDATION', 422, 'Approval threshold must be a positive integer VND amount');
  }
  const dec = new Decimal(trimmed);
  if (!dec.isFinite() || !dec.isInteger() || dec.lte(0) || dec.gt(MAX_APPROVAL_THRESHOLD_VND)) {
    throw new DomainError('VALIDATION', 422, 'Approval threshold must be a positive integer VND amount');
  }
  return dec.toFixed(0);
}

function toReminderSettings(row: {
  auto_remind_enabled: boolean;
  first_reminder_days: number;
  repeat_every_days: number;
  max_reminders: number;
  default_reminder_note: string | null;
  default_expiry_days: number | null;
  auto_remind_before_expiry_default: boolean;
  zalo_remind_enabled: boolean;
  approval_threshold_enabled: boolean;
  approval_threshold_vnd: string | null;
  reminder_templates_json?: unknown;
  version: number;
  updated_at: Date | string;
}): SignReminderSettings {
  return {
    autoRemindEnabled: row.auto_remind_enabled,
    firstReminderDays: row.first_reminder_days,
    repeatEveryDays: row.repeat_every_days,
    maxReminders: row.max_reminders,
    defaultReminderNote: row.default_reminder_note,
    defaultExpiryDays: row.default_expiry_days,
    autoRemindBeforeExpiryDefault: row.auto_remind_before_expiry_default,
    zaloRemindEnabled: row.zalo_remind_enabled,
    approvalThresholdEnabled: row.approval_threshold_enabled,
    approvalThresholdVnd:
      row.approval_threshold_vnd !== null
        ? trimDepositDecimalString(new Decimal(row.approval_threshold_vnd).toFixed())
        : null,
    reminderTemplates: parseStoredReminderTemplates(row.reminder_templates_json),
    version: row.version,
    updatedAt: (row.updated_at instanceof Date ? row.updated_at : new Date(row.updated_at)).toISOString(),
  };
}

/**
 * Reads org reminder and expiry defaults to apply when creating or instantiating a new envelope.
 * Only inherits cadence settings when auto_remind_enabled is true; default expiry, pre-expiry reminder,
 * and Zalo preference always reflect the saved org row when present.
 */
export async function readOrgReminderDefaults(
  trx: Transaction<Database>,
  orgId: string,
): Promise<OrgReminderDefaults> {
  const row = await trx
    .selectFrom('ludy_sign.reminder_settings')
    .select([
      'auto_remind_enabled',
      'first_reminder_days',
      'repeat_every_days',
      'max_reminders',
      'default_reminder_note',
      'default_expiry_days',
      'auto_remind_before_expiry_default',
      'zalo_remind_enabled',
    ])
    .where('org_id', '=', orgId)
    .orderBy('created_at')
    .orderBy('id')
    .executeTakeFirst();
  if (!row) {
    return { ...DEFAULT_ORG_REMINDER_DEFAULTS };
  }
  const cadence = row.auto_remind_enabled
    ? {
        auto_remind_cadence_enabled: true,
        reminder_first_days: row.first_reminder_days,
        reminder_repeat_days: row.repeat_every_days,
        reminder_max_count: row.max_reminders,
        reminder_custom_note: row.default_reminder_note,
      }
    : { ...DEFAULT_ENVELOPE_CADENCE };
  return {
    ...cadence,
    default_expiry_days: row.default_expiry_days,
    auto_remind_before_expiry_default: row.auto_remind_before_expiry_default,
    zalo_remind_enabled: row.zalo_remind_enabled,
  };
}

const signReminderSettingsGet = defineQuery({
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
        'default_expiry_days',
        'auto_remind_before_expiry_default',
        'zalo_remind_enabled',
        'approval_threshold_enabled',
        'approval_threshold_vnd',
        'reminder_templates_json',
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

const signReminderSettingsSave = defineCommand({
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
      .select([
        'id',
        'version',
        'default_expiry_days',
        'auto_remind_before_expiry_default',
        'zalo_remind_enabled',
        'approval_threshold_enabled',
        'approval_threshold_vnd',
        'reminder_templates_json',
      ])
      .where('org_id', '=', ctx.orgId)
      .forUpdate()
      .executeTakeFirst();

    const defaultExpiryDays =
      input.defaultExpiryDays !== undefined
        ? input.defaultExpiryDays
        : (existing?.default_expiry_days ?? null);
    const autoRemindBeforeExpiryDefault =
      input.autoRemindBeforeExpiryDefault !== undefined
        ? input.autoRemindBeforeExpiryDefault
        : (existing?.auto_remind_before_expiry_default ?? true);
    const zaloRemindEnabled =
      input.zaloRemindEnabled !== undefined
        ? input.zaloRemindEnabled
        : (existing?.zalo_remind_enabled ?? true);
    const approvalThresholdEnabled =
      input.approvalThresholdEnabled !== undefined
        ? input.approvalThresholdEnabled
        : (existing?.approval_threshold_enabled ?? false);
    const approvalThresholdVnd =
      input.approvalThresholdVnd !== undefined
        ? parseApprovalThresholdVnd(input.approvalThresholdVnd)
        : existing?.approval_threshold_vnd != null
          ? trimDepositDecimalString(new Decimal(existing.approval_threshold_vnd).toFixed())
          : null;
    if (approvalThresholdEnabled && approvalThresholdVnd === null) {
      throw new DomainError(
        'VALIDATION',
        422,
        'Approval threshold VND amount is required when monetary threshold approval is enabled',
      );
    }

    const reminderTemplates =
      input.reminderTemplates !== undefined
        ? normalizeSignReminderTemplates(input.reminderTemplates)
        : existing
          ? parseStoredReminderTemplates(existing.reminder_templates_json)
          : {};
    const reminderTemplatesJson = JSON.stringify(reminderTemplates);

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
            default_expiry_days: defaultExpiryDays,
            auto_remind_before_expiry_default: autoRemindBeforeExpiryDefault,
            zalo_remind_enabled: zaloRemindEnabled,
            approval_threshold_enabled: approvalThresholdEnabled,
            approval_threshold_vnd: approvalThresholdVnd,
            reminder_templates_json: reminderTemplatesJson,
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
            'default_expiry_days',
            'auto_remind_before_expiry_default',
            'zalo_remind_enabled',
            'approval_threshold_enabled',
            'approval_threshold_vnd',
            'reminder_templates_json',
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
            default_expiry_days: defaultExpiryDays,
            auto_remind_before_expiry_default: autoRemindBeforeExpiryDefault,
            zalo_remind_enabled: zaloRemindEnabled,
            approval_threshold_enabled: approvalThresholdEnabled,
            approval_threshold_vnd: approvalThresholdVnd,
            reminder_templates_json: reminderTemplatesJson,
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
            'default_expiry_days',
            'auto_remind_before_expiry_default',
            'zalo_remind_enabled',
            'approval_threshold_enabled',
            'approval_threshold_vnd',
            'reminder_templates_json',
            'version',
            'updated_at',
          ])
          .executeTakeFirstOrThrow();

    // Never persist free-text note or template content in the append-only audit log.
    ctx.audit({
      autoRemindEnabled: saved.auto_remind_enabled,
      firstReminderDays: saved.first_reminder_days,
      repeatEveryDays: saved.repeat_every_days,
      maxReminders: saved.max_reminders,
      hasDefaultNote: saved.default_reminder_note !== null,
      defaultExpiryDays: saved.default_expiry_days,
      autoRemindBeforeExpiryDefault: saved.auto_remind_before_expiry_default,
      zaloRemindEnabled: saved.zalo_remind_enabled,
      approvalThresholdEnabled: saved.approval_threshold_enabled,
      approvalThresholdVnd:
        saved.approval_threshold_vnd !== null
          ? trimDepositDecimalString(new Decimal(saved.approval_threshold_vnd).toFixed())
          : null,
      reminderTemplateCategories: Object.keys(reminderTemplates),
      version: saved.version,
    });

    return { configured: true, settings: toReminderSettings(saved) };
  },
});

const signReminderSettingsReset = defineCommand({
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

const envelopeReminderScheduleSet = defineCommand({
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

const envelopeExtendExpiry = defineCommand({
  name: 'sign.envelope.extend_expiry',
  input: zSignEnvelopeExtendExpiryInput.omit({ idempotencyKey: true }),
  risk: 'R2',
  sideEffect: 'external',
  access: SIGN_WRITERS,
  target: (input) => ({ type: 'sign.envelope', id: input.envelopeId }),
  writes: [ENVELOPE_EXTEND_EXPIRY_WRITE, SIGNER_PRE_EXPIRY_RESET_WRITE, SIGNING_EVENT_WRITE],
  handler: async (ctx, input): Promise<SignEnvelopeExtendExpiryResult> => {
    const userId = requireUserActor(ctx);
    if (input.expiresAt !== undefined && input.addDays !== undefined) {
      throw new DomainError('SIGN_INVALID_EXPIRY', 422, 'Specify either expiresAt or addDays, not both');
    }
    if (
      input.expiresAt === undefined &&
      input.addDays === undefined &&
      input.autoRemindBeforeExpiry === undefined
    ) {
      throw new DomainError(
        'SIGN_INVALID_EXPIRY',
        422,
        'Specify at least one of expiresAt, addDays, or autoRemindBeforeExpiry',
      );
    }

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
        'expires_at',
        'auto_remind_before_expiry',
        'retained_org_visible',
        'retained_reader_ids',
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
        'Only the envelope creator, owner, or admin can extend envelope expiry',
      );
    }
    if (row.status !== 'sent' && row.status !== 'in_progress') {
      throw new DomainError(
        'SIGN_ENVELOPE_NOT_ACTIVE',
        409,
        'Expiry can only be extended on sent or in_progress envelopes',
      );
    }
    if (row.expires_at !== null && row.expires_at.getTime() <= ctx.now.getTime()) {
      throw new DomainError('SIGN_ENVELOPE_EXPIRED', 409, 'Cannot extend expiry on an already-expired envelope');
    }
    if (input.expectedVersion !== undefined && row.version !== input.expectedVersion) {
      throw new DomainError('SIGN_VERSION_CONFLICT', 409, 'Envelope was modified concurrently', {
        version: row.version,
      });
    }

    let nextExpiresAt: Date | null;
    if (input.addDays !== undefined) {
      const base =
        row.expires_at && row.expires_at.getTime() > ctx.now.getTime()
          ? row.expires_at.getTime()
          : ctx.now.getTime();
      nextExpiresAt = new Date(base + input.addDays * DAY_MS);
    } else if (input.expiresAt !== undefined) {
      nextExpiresAt = input.expiresAt === null ? null : new Date(input.expiresAt);
    } else {
      nextExpiresAt = row.expires_at;
    }
    assertValidEnvelopeExpiry(nextExpiresAt, ctx.now);
    const nextAutoRemindBeforeExpiry = input.autoRemindBeforeExpiry ?? row.auto_remind_before_expiry;

    const nextVersion = row.version + 1;
    const updated = await ctx.trx
      .updateTable('ludy_sign.envelope')
      .set({
        expires_at: nextExpiresAt,
        auto_remind_before_expiry: nextAutoRemindBeforeExpiry,
        version: nextVersion,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .returning(['expires_at', 'auto_remind_before_expiry', 'version'])
      .executeTakeFirstOrThrow();

    if (
      nextExpiresAt === null ||
      row.expires_at === null ||
      nextExpiresAt.getTime() > row.expires_at.getTime()
    ) {
      await ctx.trx
        .updateTable('ludy_sign.signer')
        .set({ pre_expiry_reminded_at: null, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', row.id)
        .where('status', 'in', ['waiting', 'pending', 'viewed'])
        .where('pre_expiry_reminded_at', 'is not', null)
        .executeTakeFirst();
    }

    const envelopeId = row.id;
    const autoRemindBeforeExpiry = updated.auto_remind_before_expiry;
    const version = updated.version;
    const previousExpiresAtIso = row.expires_at ? row.expires_at.toISOString() : null;
    const nextExpiresAtIso = updated.expires_at ? updated.expires_at.toISOString() : null;

    await appendSigningEvent(ctx.trx, {
      orgId: ctx.orgId,
      envelopeId,
      eventType: 'reminder_schedule_updated',
      actorType: 'user',
      actorId: userId,
      actorLabel: actorLabelOf(ctx),
      documentSha256: row.source_sha256,
      payloadJson: {
        kind: 'expiry_extended',
        previousExpiresAt: previousExpiresAtIso,
        expiresAt: nextExpiresAtIso,
        autoRemindBeforeExpiry,
        version,
      },
      occurredAt: ctx.now,
    });

    ctx.audit({
      envelopeId,
      previousExpiresAt: previousExpiresAtIso,
      expiresAt: nextExpiresAtIso,
      autoRemindBeforeExpiry,
      version,
    });

    return {
      envelopeId,
      version,
      expiresAt: nextExpiresAtIso,
      autoRemindBeforeExpiry,
      previousExpiresAt: previousExpiresAtIso,
    };
  },
});

export const signReminderCommands: SignCommandList = [
  signReminderSettingsSave,
  signReminderSettingsReset,
  envelopeReminderScheduleSet,
  envelopeExtendExpiry,
];
export const signReminderQueries: SignQueryList = [signReminderSettingsGet];
