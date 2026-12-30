// SPDX-License-Identifier: AGPL-3.0-only
// Runtime.execute() command handlers for eSign Slice 1a (#3323, docs/plan/esign.md).
// Every state change on ludy_sign tables runs inside a command transaction here and appends to the hash-chained
// ludy_sign.signing_event ledger. Raw signing tokens are returned once by send / create_link and never stored.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  SIGN_DELIVERY_MODES,
  SIGN_FIELD_TYPES,
  SIGN_ROUTING_MODES,
  SIGN_SIGNER_ROLES,
  SIGN_SOURCE_KINDS,
  type MemberRole,
  type SignDeliveryMode,
  type SignSignerStatus,
} from '@ludy/db';
import { EXTRACT_LIMITS } from '@ludy/extract-contract';
import {
  SIGN_FOLLOWUP_RELATIONSHIP_KINDS,
  SIGN_MAX_IMAGE_FIELDS,
  SIGN_MAX_PAGES,
  SIGN_PAGE_PATH,
  SIGN_REMIND_MESSAGE_MAX,
  SIGN_REMIND_SUBJECT_MAX,
  SIGN_SHA256_HEX_PATTERN,
  SIGN_UNCONDITIONAL_FIELD_TYPES,
  parseSignPricingTableComputed,
  sanitizeSignSellerContact,
  tableWrite,
  validateSignFieldLogicGraph,
  zId,
  zSignEnvelopeDuplicateInput,
  zSignEnvelopeSendInput,
  zSignFieldCondition,
  zSignFieldFormula,
  zSignFieldKey,
  zSignFieldOptionsValue,
  zSignFieldValidation,
  zSignPricingTableConfig,
  zSignSellerContact,
  zSignSharedSummary,
  zSignSignerCorrectRecipientInput,
  type SignEnvelopeDuplicateResult,
} from '@ludy/kernel-contract';
import { resolveSoftHardQuota, type ResourceQuotaSnapshotReader } from '@ludy/kernel';
import {
  DomainError,
  defineCommand,
  type CommandContext,
  type ErrorStatus,
} from '@ludy/kernel-runtime';
import {
  assertCanUseProjectAcceptanceSource,
  insertEnvelopeGuardingProjectAcceptance,
} from './acceptance.ts';
import { signApiKeyCommands } from './api-keys.ts';
import { signApprovalCommands } from './approval.ts';
import { signBrandingCommands } from './branding.ts';
import { signClauseSnippetCommands } from './clause-snippets.ts';
import { signFolderCommands } from './folders.ts';
import { signFlowDraftCommands } from './flow-draft.ts';
import { signVyOpsDispatchCommands } from './vy-ops-dispatch.ts';
import { signDirectPublicCommands } from './direct-public.ts';
import { signDocxConvertCommands, verifySourceDocxProvenance } from './docx-convert.ts';
import { signDriveImportCommands } from './drive-import.ts';
import { signDossierCommands } from './dossier.ts';
import { signEnvelopeDocumentCommands } from './envelope-documents.ts';
import { appendSigningEvent } from './events.ts';
import { assertCanAccessEnvelopeRow, assertCanCreateEnvelopeForSource } from './hr-visibility.ts';
import { signInPersonCommands } from './in-person.ts';
import {
  assertCanAccessMeetingMinutesEnvelopeRow,
  assertCanActOnMeetingMinutesEnvelope,
  assertCanCreateMeetingMinutesEnvelope,
  assertMeetingMinutesCurrent,
} from './meeting-visibility.ts';
import { signManifest } from './manifest.ts';
import { signNotificationCommands } from './notifications.ts';
import {
  ENVELOPE_PAGE_TEXT_WRITE_COLS,
  signPageTextCommands,
  upsertEnvelopeDocumentPageTexts,
} from './page-text.ts';
import { signPublicCommands } from './public-commands.ts';
import { generateRawSigningToken, hashSignPasscode, hashSigningToken, maskEmail } from './sealing.ts';
import {
  SIGN_CORRECT_INVITE_MAIL_SOURCE,
  SIGN_INVITE_MAIL_TEMPLATE,
  SIGN_REMIND_MAIL_SOURCE,
  SIGN_REMIND_MAIL_TEMPLATE,
  queueSignCompletedEmail,
  queueSignInviteEmail,
} from './sign-mail.ts';
import { ENVELOPE_VERSION_WRITE,
  MAIL_MESSAGE_WRITE,
  SIGNING_EVENT_WRITE,
  SIGNING_OTP_INVALIDATE_WRITE,
  SIGNING_TOKEN_WRITE,
  ENVELOPE_DEPOSIT_FREEZE_WRITE,
  SIGN_MAX_LINK_HOURS,
  WEBHOOK_DELIVERY_ENQUEUE_WRITE,
  assertSignSourceFileConfidentiality,
  assertEsignQuotaForCreate,
  assertEnvelopeDraftUnlocked,
  assertValidEnvelopeExpiry,
  expireEnvelopeInTrx,
  getContextEsignQuota,
  isDirectLinkEnvelopeInTrx,
  setContextEsignQuota,
  parseFieldCondition,
  parseFieldFormula,
  parseFieldOptions,
  parseFieldValidation,
  ERASED_MINUTES_TITLE,
  requireSignSourceFile,
  resolvePrimaryEnvelopeDocMeta,
  rethrowSignInvalidSigner,
  sanitizeSharedSummaryForWrite,
  assertQuoteDiscountApproved,
  sendDraftEnvelope,
  serializeFieldCondition,
  serializeFieldFormula,
  serializeFieldOptionsForType,
  serializeFieldValidation,
  zSignInspectDetectedTags,
  type IssuedSigningLink, type SignCommandList } from './shared.ts';
import { signDepositCommands } from './deposit.ts';
import { signInstallmentCommands } from './installments.ts';
import { signBulkCommands } from './bulk-send.ts';
import { signCaCommands } from './ca.ts';
import { signChangeRequestCommands } from './change-requests.ts';
import { signPostSealCommands } from './post-seal.ts';
import { signCommentCommands } from './comments.ts';
import { signKycCommands } from './kyc.ts';
import { resolveSealedContractValueFromFields, signObligationCommands } from './obligations.ts';
import { signPlaybookCommands } from './playbook.ts';
import { signMessagingCommands } from './messaging.ts';
import { signSealConfigCommands } from './seal-config.ts';
import { signTemplateCatalogCommands } from './template-catalog.ts';
import { signProfileCommands } from './profiles.ts';
import {
  envelopeCadenceColumnsOf,
  normalizeSignReminderText,
  readOrgReminderDefaults,
  resolveDefaultEnvelopeExpiry,
  signReminderCommands,
} from './reminders.ts';
import { signScheduledSendCommands } from './scheduled-send.ts';
import { signTemplateCommands } from './templates.ts';
import { envelopeCadenceRemindSweep, envelopePreExpiryRemindSweep } from './today-and-reminders.ts';
import { enqueueSignWebhookEvent, signWebhookCommands } from './webhooks.ts';
import { signAnchorCommands } from './anchor.ts';

export type { IssuedSigningLink };

const WRITERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const REMIND_COOLDOWN_MS = 5 * 60_000;
const DEFAULT_LINK_TTL_HOURS = SIGN_MAX_LINK_HOURS;
export const DEFAULT_RETENTION_DAYS = 30;
export const DEFAULT_OTP_RETENTION_HOURS = 24;
const EXPIRE_SWEEP_BATCH = 100;
const NORM_SCALE = 1_000_000;
const MAX_ROUTING_ORDER = 100;

const zNormMin0 = z.number().finite().min(0).lt(1);
const zNormSpan = z.number().finite().gt(0).lte(1);

function toMicroNorm(value: number): number {
  return Math.round(value * NORM_SCALE);
}

function formatMicroNorm(micro: number): string {
  return (micro / NORM_SCALE).toFixed(6);
}

function nextDefaultRoutingOrder(existing: ReadonlyArray<{ routing_order: number }>): number {
  const maxOrder = existing.reduce((max, item) => Math.max(max, item.routing_order), 0);
  if (maxOrder < MAX_ROUTING_ORDER) {
    return maxOrder + 1;
  }
  const used = new Set(existing.map((item) => item.routing_order));
  for (let order = 1; order <= MAX_ROUTING_ORDER; order += 1) {
    if (!used.has(order)) return order;
  }
  return MAX_ROUTING_ORDER;
}

const target = (input: { envelopeId: string }) => ({ type: 'sign.envelope', id: input.envelopeId });

function userOf(ctx: CommandContext): string {
  if (ctx.actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Only authenticated workspace members can run this action');
  }
  return ctx.actor.userId;
}

function assertSystem(ctx: CommandContext): void {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Only system workers can run this action');
  }
}

function actorLabelOf(ctx: CommandContext): string {
  if (ctx.actor.type === 'user') return `user:${ctx.actor.userId}`;
  if (ctx.actor.type === 'system') return `system:${ctx.actor.component}`;
  return `actor:${ctx.actor.type}`;
}

async function lockEnvelope(ctx: CommandContext, envelopeId: string) {
  const row = await ctx.trx
    .selectFrom('ludy_sign.envelope')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', envelopeId)
    .forUpdate()
    .executeTakeFirst();
  if (!row) throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
  assertCanAccessEnvelopeRow(ctx, row);
  await assertCanAccessMeetingMinutesEnvelopeRow(ctx, row);
  return row;
}

function assertDraft(status: string): void {
  if (status !== 'draft') {
    throw new DomainError('SIGN_ENVELOPE_NOT_DRAFT', 409, 'Envelope can no longer be edited once sent');
  }
}

// The title the cleanup gives an erased minutes envelope is reserved, so a member cannot set it by hand (#6129).
const notErasedMinutesTitle = (t: string): boolean => t !== ERASED_MINUTES_TITLE;

function assertEditableDraft(row: {
  status: string;
  approval_status?: string | null | undefined;
  direct_link_id: string | null;
  pending_merge_values_json: unknown;
}): void {
  assertEnvelopeDraftUnlocked(row);
  if (row.direct_link_id !== null || row.pending_merge_values_json !== null) {
    throw new DomainError(
      'SIGN_INVALID_SOURCE',
      409,
      'Draft fields and recipients cannot be edited while preparing a public self-serve or Word-merge envelope',
    );
  }
}

const zEnvelopeCreate = z.strictObject({
  title: z.string().trim().min(1).max(300).refine(notErasedMinutesTitle, 'This title is reserved'),
  subject: z.string().trim().min(1).max(300).nullable().optional(),
  message: z.string().trim().max(5000).nullable().optional(),
  routingMode: z.enum(SIGN_ROUTING_MODES).default('parallel'),
  allowDelegation: z.boolean().optional(),
  sourceKind: z.enum(SIGN_SOURCE_KINDS).default('standalone'),
  sourceId: zId.nullable().optional(),
  sourceFileId: zId,
  sourceDocxSha256: z.string().regex(SIGN_SHA256_HEX_PATTERN).optional(),
  expectedQuoteVersion: z.number().int().min(1).optional(),
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
  autoRemindBeforeExpiry: z.boolean().optional(),
});

export const envelopeCreate = defineCommand({
  name: 'sign.envelope.create',
  input: zEnvelopeCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope', [
      'org_id',
      'title',
      'subject',
      'message',
      'status',
      'routing_mode',
      'allow_delegation',
      'source_kind',
      'source_id',
      'source_file_id',
      'source_storage_key',
      'source_generation',
      'source_sha256',
      'inspect_status',
      'expires_at',
      'auto_remind_before_expiry',
      'auto_remind_cadence_enabled',
      'reminder_first_days',
      'reminder_repeat_days',
      'reminder_max_count',
      'reminder_custom_note',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    SIGNING_EVENT_WRITE,
  ],
  handler: async (ctx, input) => {
    const userId = userOf(ctx);
    await assertEsignQuotaForCreate(ctx, getContextEsignQuota(ctx));
    const sourceId = input.sourceId ?? null;
    if (input.sourceKind === 'external_archived') {
      throw new DomainError(
        'SIGN_INVALID_SOURCE',
        422,
        'Use sign.envelope.archive_external to archive externally signed PDFs',
      );
    }
    if (input.sourceKind === 'standalone' && sourceId !== null) {
      throw new DomainError('SIGN_INVALID_SOURCE', 422, 'Standalone envelopes cannot specify sourceId');
    }
    if (input.sourceKind !== 'standalone' && sourceId === null) {
      throw new DomainError('SIGN_INVALID_SOURCE', 422, 'Linked envelopes require sourceId');
    }
    if (input.expectedQuoteVersion !== undefined) {
      if (input.sourceKind !== 'crm_quote') {
        throw new DomainError(
          'SIGN_INVALID_SOURCE',
          422,
          'expectedQuoteVersion is only supported for crm_quote envelopes',
        );
      }
      const quoteRes = await ctx.query<{ version: number; status: string }>('crm.quote.sign_check', {
        quoteId: sourceId as string,
      });
      if (quoteRes.status === 'not_installed') {
        throw new DomainError('MODULE_OFF', 404, 'Ứng dụng CRM chưa được bật cho công ty này', {
          module: 'crm',
        });
      }
      if (
        quoteRes.value.status === 'declined' ||
        quoteRes.value.status === 'superseded' ||
        quoteRes.value.version !== input.expectedQuoteVersion
      ) {
        throw new DomainError(
          'STALE_VERSION',
          409,
          'Báo giá này vừa được người khác sửa; hãy mở lại để xem bản mới',
        );
      }
    }
    if (input.sourceKind === 'crm_quote') await assertQuoteDiscountApproved(ctx, sourceId as string, userId);
    assertCanCreateEnvelopeForSource(ctx, input.sourceKind);
    const reminderDefaults = await readOrgReminderDefaults(ctx.trx, ctx.orgId);
    const expiresAt = resolveDefaultEnvelopeExpiry(input.expiresAt, reminderDefaults.default_expiry_days, ctx.now);
    assertValidEnvelopeExpiry(expiresAt, ctx.now);
    await assertCanCreateMeetingMinutesEnvelope(ctx, input.sourceKind, sourceId);
    await assertCanUseProjectAcceptanceSource(ctx, input.sourceKind, sourceId);

    const file = await requireSignSourceFile(ctx, input.sourceFileId);
    await assertSignSourceFileConfidentiality(ctx, {
      fileId: file.id,
      storageKey: file.storage_key,
      sourceKind: input.sourceKind,
      sourceId,
      envelopeCreatedAt: ctx.now,
      allowTemplate: false,
    });

    if (input.sourceDocxSha256) {
      await verifySourceDocxProvenance(ctx, input.sourceDocxSha256, file.sha256);
    }

    const row = await insertEnvelopeGuardingProjectAcceptance(input.sourceKind, () =>
      ctx.trx
        .insertInto('ludy_sign.envelope')
        .values({
          org_id: ctx.orgId,
          title: input.title,
          subject: input.subject ?? null,
          message: input.message ?? null,
          status: 'draft',
          routing_mode: input.routingMode,
          allow_delegation: input.allowDelegation ?? false,
          source_kind: input.sourceKind,
          source_id: sourceId,
          source_file_id: file.id,
          source_storage_key: file.storage_key,
          source_generation: file.generation,
          source_sha256: file.sha256,
          inspect_status: 'pending',
          expires_at: expiresAt,
          auto_remind_before_expiry: input.autoRemindBeforeExpiry ?? reminderDefaults.auto_remind_before_expiry_default,
          ...envelopeCadenceColumnsOf(reminderDefaults),
          created_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning(['id', 'status', 'inspect_status', 'version'])
        .executeTakeFirstOrThrow(),
    );

    await appendSigningEvent(ctx.trx, {
      orgId: ctx.orgId,
      envelopeId: row.id,
      eventType: 'envelope_created',
      actorType: 'user',
      actorId: userId,
      actorLabel: actorLabelOf(ctx),
      documentSha256: file.sha256,
      payloadJson: input.sourceDocxSha256
        ? { routingMode: input.routingMode, sourceKind: input.sourceKind, sourceDocxSha256: input.sourceDocxSha256 }
        : { routingMode: input.routingMode, sourceKind: input.sourceKind },
      occurredAt: ctx.now,
    });

    await ctx.emit('sign.envelope.inspect_queued', { envelopeId: row.id });
    ctx.audit({
      envelopeId: row.id,
      sourceFileId: file.id,
      routingMode: input.routingMode,
      sourceKind: input.sourceKind,
      ...(input.sourceDocxSha256 ? { sourceDocxSha256: input.sourceDocxSha256 } : {}),
    });
    return {
      envelopeId: row.id,
      status: row.status,
      inspectStatus: row.inspect_status,
      version: row.version,
    };
  },
});

const zEnvelopeArchiveExternal = z.strictObject({
  title: z.string().trim().min(1).max(300).refine(notErasedMinutesTitle, 'This title is reserved'),
  sourceFileId: zId,
  signedAt: z.iso.datetime({ offset: true }).nullable().optional(),
  folderId: zId.nullable().optional(),
  notes: z.string().trim().max(5000).nullable().optional(),
});

const envelopeArchiveExternal = defineCommand({
  name: 'sign.envelope.archive_external',
  input: zEnvelopeArchiveExternal,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope', [
      'org_id',
      'title',
      'message',
      'status',
      'routing_mode',
      'allow_delegation',
      'source_kind',
      'source_id',
      'source_file_id',
      'source_storage_key',
      'source_generation',
      'source_sha256',
      'inspect_status',
      'seal_status',
      'completed_at',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope_folder', [
      'org_id',
      'envelope_id',
      'folder_id',
      'assigned_by',
      'created_at',
    ]),
    SIGNING_EVENT_WRITE,
  ],
  handler: async (ctx, input) => {
    const userId = userOf(ctx);
    const completedAt = input.signedAt ? new Date(input.signedAt) : ctx.now;
    if (Number.isNaN(completedAt.getTime())) {
      throw new DomainError('SIGN_INVALID_SIGNED_AT', 422, 'signedAt must be a valid ISO timestamp');
    }

    const folderId = input.folderId ?? null;
    if (folderId !== null) {
      const folder = await ctx.trx
        .selectFrom('ludy_sign.folder')
        .select(['id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', folderId)
        .forShare()
        .executeTakeFirst();
      if (!folder) {
        throw new DomainError('SIGN_FOLDER_NOT_FOUND', 404, 'Folder not found');
      }
    }

    const file = await requireSignSourceFile(ctx, input.sourceFileId);
    await assertSignSourceFileConfidentiality(ctx, {
      fileId: file.id,
      storageKey: file.storage_key,
      sourceKind: 'external_archived',
      sourceId: null,
      envelopeCreatedAt: ctx.now,
      allowTemplate: false,
    });

    const row = await ctx.trx
      .insertInto('ludy_sign.envelope')
      .values({
        org_id: ctx.orgId,
        title: input.title,
        message: input.notes ?? null,
        status: 'completed',
        routing_mode: 'parallel',
        allow_delegation: false,
        source_kind: 'external_archived',
        source_id: null,
        source_file_id: file.id,
        source_storage_key: file.storage_key,
        source_generation: file.generation,
        source_sha256: file.sha256,
        inspect_status: 'pending',
        seal_status: null,
        completed_at: completedAt,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id', 'status', 'source_kind', 'inspect_status', 'completed_at', 'version'])
      .executeTakeFirstOrThrow();

    if (folderId !== null) {
      await ctx.trx
        .insertInto('ludy_sign.envelope_folder')
        .values({
          org_id: ctx.orgId,
          envelope_id: row.id,
          folder_id: folderId,
          assigned_by: userId,
          created_at: ctx.now,
        })
        .execute();
    }

    await appendSigningEvent(ctx.trx, {
      orgId: ctx.orgId,
      envelopeId: row.id,
      eventType: 'envelope_created',
      actorType: 'user',
      actorId: userId,
      actorLabel: actorLabelOf(ctx),
      documentSha256: file.sha256,
      payloadJson: {
        sourceKind: 'external_archived',
        completedAt: completedAt.toISOString(),
        ...(folderId !== null ? { folderId } : {}),
      },
      occurredAt: ctx.now,
    });

    await ctx.emit('sign.envelope.inspect_queued', { envelopeId: row.id });
    ctx.audit({
      envelopeId: row.id,
      sourceFileId: file.id,
      sourceKind: 'external_archived',
      completedAt: completedAt.toISOString(),
      ...(folderId !== null ? { folderId } : {}),
    });
    return {
      envelopeId: row.id,
      status: row.status,
      sourceKind: row.source_kind,
      inspectStatus: row.inspect_status,
      completedAt: (row.completed_at ?? completedAt).toISOString(),
      folderId,
      version: row.version,
    };
  },
});

const zEnvelopeCreateFollowup = z.strictObject({
  parentEnvelopeId: zId,
  relationshipKind: z.enum(SIGN_FOLLOWUP_RELATIONSHIP_KINDS),
  title: z.string().trim().min(1).max(300).refine(notErasedMinutesTitle, 'This title is reserved'),
  subject: z.string().trim().min(1).max(300).nullable().optional(),
  message: z.string().trim().max(5000).nullable().optional(),
  sourceFileId: zId,
  sourceDocxSha256: z.string().regex(SIGN_SHA256_HEX_PATTERN).optional(),
  copySigners: z.boolean().default(true),
  routingMode: z.enum(SIGN_ROUTING_MODES).optional(),
  allowDelegation: z.boolean().optional(),
  autoRemindBeforeExpiry: z.boolean().optional(),
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
});

const envelopeCreateFollowup = defineCommand({
  name: 'sign.envelope.create_followup',
  input: zEnvelopeCreateFollowup,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope', [
      'org_id',
      'title',
      'subject',
      'message',
      'status',
      'routing_mode',
      'allow_delegation',
      'source_kind',
      'source_id',
      'parent_envelope_id',
      'relationship_kind',
      'source_file_id',
      'source_storage_key',
      'source_generation',
      'source_sha256',
      'inspect_status',
      'expires_at',
      'auto_remind_before_expiry',
      'auto_remind_cadence_enabled',
      'reminder_first_days',
      'reminder_repeat_days',
      'reminder_max_count',
      'reminder_custom_note',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'signer', [
      'org_id',
      'envelope_id',
      'role_key',
      'routing_order',
      'signer_role',
      'role_label',
      'name',
      'email',
      'phone',
      'delivery_mode',
      'require_email_otp',
      'user_id',
      'status',
      'created_at',
      'updated_at',
    ]),
    SIGNING_EVENT_WRITE,
  ],
  handler: async (ctx, input) => {
    const userId = userOf(ctx);
    await assertEsignQuotaForCreate(ctx, getContextEsignQuota(ctx));
    const parent = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select([
        'id',
        'status',
        'source_kind',
        'source_id',
        'routing_mode',
        'allow_delegation',
        'created_by',
        'retained_org_visible',
        'retained_reader_ids',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.parentEnvelopeId)
      .executeTakeFirst();
    if (!parent) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Parent envelope not found');
    }
    assertCanAccessEnvelopeRow(ctx, parent, 'Parent envelope not found');
    await assertCanAccessMeetingMinutesEnvelopeRow(ctx, parent, 'Parent envelope not found');

    if (parent.source_kind === 'meeting_minutes') {
      throw new DomainError(
        'SIGN_INVALID_PARENT',
        422,
        'Meeting minutes envelopes cannot have contract follow-ups',
      );
    }
    if (parent.status !== 'completed') {
      throw new DomainError(
        'SIGN_INVALID_PARENT',
        409,
        'Follow-up envelopes can only be created from a completed envelope',
      );
    }

    const childSourceKind = parent.source_kind === 'hr_contract' ? 'hr_contract' : 'standalone';
    const childSourceId = parent.source_kind === 'hr_contract' ? parent.source_id : null;
    assertCanCreateEnvelopeForSource(ctx, childSourceKind);

    const reminderDefaults = await readOrgReminderDefaults(ctx.trx, ctx.orgId);
    const expiresAt = resolveDefaultEnvelopeExpiry(input.expiresAt, reminderDefaults.default_expiry_days, ctx.now);
    assertValidEnvelopeExpiry(expiresAt, ctx.now);

    const file = await requireSignSourceFile(ctx, input.sourceFileId);
    await assertSignSourceFileConfidentiality(ctx, {
      fileId: file.id,
      storageKey: file.storage_key,
      sourceKind: childSourceKind,
      sourceId: childSourceId,
      envelopeCreatedAt: ctx.now,
      allowTemplate: false,
    });

    if (input.sourceDocxSha256) {
      await verifySourceDocxProvenance(ctx, input.sourceDocxSha256, file.sha256);
    }

    const childRoutingMode = input.routingMode ?? parent.routing_mode;
    const childAllowDelegation = input.allowDelegation ?? parent.allow_delegation;

    const row = await ctx.trx
      .insertInto('ludy_sign.envelope')
      .values({
        org_id: ctx.orgId,
        title: input.title,
        subject: input.subject ?? null,
        message: input.message ?? null,
        status: 'draft',
        routing_mode: childRoutingMode,
        allow_delegation: childAllowDelegation,
        source_kind: childSourceKind,
        source_id: childSourceId,
        parent_envelope_id: parent.id,
        relationship_kind: input.relationshipKind,
        source_file_id: file.id,
        source_storage_key: file.storage_key,
        source_generation: file.generation,
        source_sha256: file.sha256,
        inspect_status: 'pending',
        expires_at: expiresAt,
        auto_remind_before_expiry: input.autoRemindBeforeExpiry ?? reminderDefaults.auto_remind_before_expiry_default,
        ...envelopeCadenceColumnsOf(reminderDefaults),
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id', 'status', 'inspect_status', 'version'])
      .executeTakeFirstOrThrow();

    let copiedSignersCount = 0;
    if (input.copySigners) {
      const parentSigners = await ctx.trx
        .selectFrom('ludy_sign.signer')
        .select([
          'role_key',
          'routing_order',
          'signer_role',
          'role_label',
          'name',
          'email',
          'phone',
          'delivery_mode',
          'require_email_otp',
          'user_id',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', parent.id)
        .orderBy('routing_order', 'asc')
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .execute();

      if (parentSigners.length > EXTRACT_LIMITS.maxPdfSealSigners) {
        throw new DomainError(
          'SIGN_SIGNER_LIMIT',
          409,
          `An envelope can have at most ${EXTRACT_LIMITS.maxPdfSealSigners} signers`,
        );
      }

      if (parentSigners.length > 0) {
        try {
          await ctx.trx
            .insertInto('ludy_sign.signer')
            .values(
              parentSigners.map((s) => ({
                org_id: ctx.orgId,
                envelope_id: row.id,
                role_key: s.role_key,
                routing_order: s.routing_order,
                signer_role: s.signer_role,
                role_label: s.role_label,
                name: s.name,
                email: s.email,
                phone: s.phone,
                delivery_mode: s.delivery_mode,
                require_email_otp: s.require_email_otp,
                user_id: s.signer_role === 'cc' ? null : (s.user_id ?? null),
                status: 'waiting' as const,
                created_at: ctx.now,
                updated_at: ctx.now,
              })),
            )
            .execute();
        } catch (err) {
          rethrowSignInvalidSigner(err);
        }
        copiedSignersCount = parentSigners.length;
      }
    }

    await appendSigningEvent(ctx.trx, {
      orgId: ctx.orgId,
      envelopeId: row.id,
      eventType: 'envelope_created',
      actorType: 'user',
      actorId: userId,
      actorLabel: actorLabelOf(ctx),
      documentSha256: file.sha256,
      payloadJson: {
        routingMode: childRoutingMode,
        sourceKind: childSourceKind,
        parent_envelope_id: parent.id,
        relationship_kind: input.relationshipKind,
        copiedSignersCount,
        ...(input.sourceDocxSha256 ? { sourceDocxSha256: input.sourceDocxSha256 } : {}),
      },
      occurredAt: ctx.now,
    });

    await ctx.emit('sign.envelope.inspect_queued', { envelopeId: row.id });
    ctx.audit({
      envelopeId: row.id,
      parentEnvelopeId: parent.id,
      relationshipKind: input.relationshipKind,
      sourceFileId: file.id,
      routingMode: childRoutingMode,
      sourceKind: childSourceKind,
      copiedSignersCount,
    });
    return {
      envelopeId: row.id,
      status: row.status,
      inspectStatus: row.inspect_status,
      version: row.version,
    };
  },
});

const zPageDimension = z.strictObject({
  page: z.number().int().min(1).max(EXTRACT_LIMITS.maxPdfSignPages),
  widthPt: z.number().finite().positive(),
  heightPt: z.number().finite().positive(),
  rotation: z.number().int(),
});

const zInspectPageText = z.strictObject({
  page: z.number().int().min(1).max(SIGN_MAX_PAGES),
  text: z.string().max(EXTRACT_LIMITS.maxTextChars),
});

const zEnvelopeInspectComplete = z.discriminatedUnion('outcome', [
  z.strictObject({
    envelopeId: zId,
    documentId: zId.optional(),
    outcome: z.literal('passed'),
    pageCount: z.number().int().min(1).max(EXTRACT_LIMITS.maxPdfSignPages),
    pageDimensions: z.array(zPageDimension).min(1).max(EXTRACT_LIMITS.maxPdfSignPages),
    detectedTags: zSignInspectDetectedTags,
    pages: z.array(zInspectPageText).min(1).max(EXTRACT_LIMITS.maxPdfSignPages).optional(),
  }),
  z.strictObject({
    envelopeId: zId,
    documentId: zId.optional(),
    outcome: z.literal('failed'),
    error: z.string().min(1).max(500),
  }),
]);

const envelopeInspectComplete = defineCommand({
  name: 'sign.envelope.inspect_complete',
  input: zEnvelopeInspectComplete,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope', [
      'inspect_status',
      'inspect_error',
      'page_count',
      'page_dimensions_json',
      'detected_tags_json',
      'version',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope_document', [
      'inspect_status',
      'inspect_error',
      'page_count',
      'page_dimensions_json',
      'detected_tags_json',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope_page_text', ENVELOPE_PAGE_TEXT_WRITE_COLS),
    SIGNING_EVENT_WRITE,
  ],
  handler: async (ctx, input) => {
    assertSystem(ctx);
    const row = await lockEnvelope(ctx, input.envelopeId);
    let resolvedDocumentId = input.documentId;
    if (!resolvedDocumentId && row.source_file_id) {
      const materializedDoc = await ctx.trx
        .selectFrom('ludy_sign.envelope_document')
        .select(['id'])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', row.id)
        .where('file_id', '=', row.source_file_id)
        .orderBy('doc_index', 'asc')
        .orderBy('id', 'asc')
        .forUpdate()
        .executeTakeFirst();
      if (materializedDoc) {
        resolvedDocumentId = materializedDoc.id;
      }
    }
    const checkPendingDocxMerge = async (targetDoc?: { id: string; doc_index: number }): Promise<boolean> => {
      if (row.inspect_status !== 'pending') return false;
      const createdEvt = await ctx.trx
        .selectFrom('ludy_sign.signing_event')
        .select(['payload_json'])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', row.id)
        .where('event_type', '=', 'envelope_created')
        .orderBy('seq', 'asc')
        .executeTakeFirst();
      if (!createdEvt?.payload_json || typeof createdEvt.payload_json !== 'object') return false;
      const payload = createdEvt.payload_json as {
        pendingDocxMerge?: unknown;
        pendingDocxMergeDocIds?: unknown;
      };
      if (payload.pendingDocxMerge !== true) return false;
      if (targetDoc && Array.isArray(payload.pendingDocxMergeDocIds)) {
        return payload.pendingDocxMergeDocIds.includes(targetDoc.id);
      }
      return targetDoc ? targetDoc.doc_index === 1 : true;
    };
    if (resolvedDocumentId) {
      const doc = await ctx.trx
        .selectFrom('ludy_sign.envelope_document')
        .select(['id', 'doc_index', 'source_sha256', 'inspect_status', 'page_count'])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', row.id)
        .where('id', '=', resolvedDocumentId)
        .forUpdate()
        .executeTakeFirst();
      if (!doc) {
        throw new DomainError('SIGN_DOCUMENT_NOT_FOUND', 404, 'Packet document not found');
      }
      if (await checkPendingDocxMerge(doc)) {
        ctx.audit({
          envelopeId: row.id,
          documentId: doc.id,
          status: row.status,
          inspectStatus: doc.inspect_status,
          alreadyHandled: true,
          skippedForPendingDocxMerge: true,
        });
        return { envelopeId: row.id, inspectStatus: row.inspect_status, pageCount: row.page_count };
      }
      const inspectableDocStatus =
        row.status === 'draft' || (row.status === 'completed' && row.source_kind === 'external_archived');
      if (!inspectableDocStatus || doc.inspect_status !== 'pending') {
        ctx.audit({
          envelopeId: row.id,
          documentId: doc.id,
          status: row.status,
          inspectStatus: doc.inspect_status,
          alreadyHandled: true,
          idempotent: doc.inspect_status !== 'pending',
        });
        return { envelopeId: row.id, inspectStatus: row.inspect_status, pageCount: row.page_count };
      }

      if (input.outcome === 'passed') {
        if (input.pageDimensions.length !== input.pageCount) {
          throw new DomainError('SIGN_INVALID_INSPECT', 422, 'pageDimensions length must equal pageCount');
        }
        for (const tag of input.detectedTags) {
          if (tag.pageNumber > input.pageCount) {
            throw new DomainError(
              'SIGN_INVALID_INSPECT',
              422,
              `Detected tag pageNumber ${tag.pageNumber} exceeds pageCount ${input.pageCount}`,
            );
          }
        }
        await ctx.trx
          .updateTable('ludy_sign.envelope_document')
          .set({
            inspect_status: 'passed',
            inspect_error: null,
            page_count: input.pageCount,
            page_dimensions_json: JSON.stringify(input.pageDimensions),
            detected_tags_json: JSON.stringify(input.detectedTags),
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', doc.id)
          .execute();
        if (input.pages && input.pages.length > 0) {
          await upsertEnvelopeDocumentPageTexts(ctx.trx, {
            orgId: ctx.orgId,
            envelopeId: row.id,
            documentId: doc.id,
            docIndex: doc.doc_index,
            sourceSha256: doc.source_sha256,
            pages: input.pages,
            now: ctx.now,
          });
        }
        const synced = await ctx.trx
          .selectFrom('ludy_sign.envelope')
          .select(['inspect_status', 'page_count', 'version'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', row.id)
          .executeTakeFirstOrThrow();
        await ctx.trx
          .updateTable('ludy_sign.envelope')
          .set({ version: synced.version + 1, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', row.id)
          .execute();
        await appendSigningEvent(ctx.trx, {
          orgId: ctx.orgId,
          envelopeId: row.id,
          eventType: 'document_inspected',
          actorType: 'system',
          actorLabel: actorLabelOf(ctx),
          documentSha256: doc.source_sha256,
          payloadJson: {
            documentId: doc.id,
            docIndex: doc.doc_index,
            pageCount: input.pageCount,
            detectedTagCount: input.detectedTags.length,
          },
          occurredAt: ctx.now,
        });
        ctx.audit({
          envelopeId: row.id,
          documentId: doc.id,
          inspectStatus: synced.inspect_status,
          pageCount: input.pageCount,
          detectedTagCount: input.detectedTags.length,
        });
        return { envelopeId: row.id, inspectStatus: synced.inspect_status, pageCount: synced.page_count };
      }

      await ctx.trx
        .updateTable('ludy_sign.envelope_document')
        .set({
          inspect_status: 'failed',
          inspect_error: input.error,
          detected_tags_json: null,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', doc.id)
        .execute();
      const synced = await ctx.trx
        .selectFrom('ludy_sign.envelope')
        .select(['inspect_status', 'page_count', 'version'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.id)
        .executeTakeFirstOrThrow();
      await ctx.trx
        .updateTable('ludy_sign.envelope')
        .set({ version: synced.version + 1, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.id)
        .execute();
      await appendSigningEvent(ctx.trx, {
        orgId: ctx.orgId,
        envelopeId: row.id,
        eventType: 'document_inspect_failed',
        actorType: 'system',
        actorLabel: actorLabelOf(ctx),
        documentSha256: doc.source_sha256,
        payloadJson: { documentId: doc.id, docIndex: doc.doc_index, error: input.error },
        occurredAt: ctx.now,
      });
      ctx.audit({ envelopeId: row.id, documentId: doc.id, inspectStatus: 'failed' });
      return { envelopeId: row.id, inspectStatus: synced.inspect_status, pageCount: synced.page_count };
    }
    const inspectableEnvelopeStatus =
      row.status === 'draft' || (row.status === 'completed' && row.source_kind === 'external_archived');
    if (!inspectableEnvelopeStatus || row.inspect_status !== 'pending') {
      ctx.audit({
        envelopeId: row.id,
        status: row.status,
        inspectStatus: row.inspect_status,
        alreadyHandled: true,
        idempotent: row.inspect_status !== 'pending',
      });
      return { envelopeId: row.id, inspectStatus: row.inspect_status, pageCount: row.page_count };
    }
    if (await checkPendingDocxMerge()) {
      ctx.audit({
        envelopeId: row.id,
        status: row.status,
        inspectStatus: row.inspect_status,
        alreadyHandled: true,
        skippedForPendingDocxMerge: true,
      });
      return { envelopeId: row.id, inspectStatus: row.inspect_status, pageCount: row.page_count };
    }
    if (input.outcome === 'passed') {
      if (input.pageDimensions.length !== input.pageCount) {
        throw new DomainError('SIGN_INVALID_INSPECT', 422, 'pageDimensions length must equal pageCount');
      }
      for (const tag of input.detectedTags) {
        if (tag.pageNumber > input.pageCount) {
          throw new DomainError(
            'SIGN_INVALID_INSPECT',
            422,
            `Detected tag pageNumber ${tag.pageNumber} exceeds pageCount ${input.pageCount}`,
          );
        }
      }
      const nextVersion = row.version + 1;
      await ctx.trx
        .updateTable('ludy_sign.envelope')
        .set({
          inspect_status: 'passed',
          inspect_error: null,
          page_count: input.pageCount,
          page_dimensions_json: JSON.stringify(input.pageDimensions),
          detected_tags_json: JSON.stringify(input.detectedTags),
          version: nextVersion,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.id)
        .execute();
      if (input.pages && input.pages.length > 0) {
        await upsertEnvelopeDocumentPageTexts(ctx.trx, {
          orgId: ctx.orgId,
          envelopeId: row.id,
          documentId: null,
          docIndex: 1,
          sourceSha256: row.source_sha256,
          pages: input.pages,
          now: ctx.now,
        });
      }
      await appendSigningEvent(ctx.trx, {
        orgId: ctx.orgId,
        envelopeId: row.id,
        eventType: 'document_inspected',
        actorType: 'system',
        actorLabel: actorLabelOf(ctx),
        documentSha256: row.source_sha256,
        payloadJson: { pageCount: input.pageCount, detectedTagCount: input.detectedTags.length },
        occurredAt: ctx.now,
      });
      ctx.audit({
        envelopeId: row.id,
        inspectStatus: 'passed',
        pageCount: input.pageCount,
        detectedTagCount: input.detectedTags.length,
      });
      return { envelopeId: row.id, inspectStatus: 'passed' as const, pageCount: input.pageCount };
    }
    const nextVersion = row.version + 1;
    await ctx.trx
      .updateTable('ludy_sign.envelope')
      .set({
        inspect_status: 'failed',
        inspect_error: input.error,
        detected_tags_json: null,
        version: nextVersion,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();
    await appendSigningEvent(ctx.trx, {
      orgId: ctx.orgId,
      envelopeId: row.id,
      eventType: 'document_inspect_failed',
      actorType: 'system',
      actorLabel: actorLabelOf(ctx),
      documentSha256: row.source_sha256,
      payloadJson: { error: input.error },
      occurredAt: ctx.now,
    });
    ctx.audit({ envelopeId: row.id, inspectStatus: 'failed' });
    return { envelopeId: row.id, inspectStatus: 'failed' as const, pageCount: null };
  },
});

const zEnvelopeUpdate = z.strictObject({
  envelopeId: zId,
  expectedVersion: z.number().int().positive().optional(),
  title: z.string().trim().min(1).max(300).refine(notErasedMinutesTitle, 'This title is reserved').optional(),
  subject: z.string().trim().min(1).max(300).nullable().optional(),
  message: z.string().trim().max(5000).nullable().optional(),
  routingMode: z.enum(SIGN_ROUTING_MODES).optional(),
  allowDelegation: z.boolean().optional(),
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
  autoRemindBeforeExpiry: z.boolean().optional(),
  sellerContact: zSignSellerContact.nullable().optional(),
});

const envelopeUpdate = defineCommand({
  name: 'sign.envelope.update',
  input: zEnvelopeUpdate,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope', [
      'title',
      'subject',
      'message',
      'routing_mode',
      'allow_delegation',
      'expires_at',
      'auto_remind_before_expiry',
      'seller_contact_json',
      'version',
      'updated_at',
    ]),
    SIGNING_EVENT_WRITE,
  ],
  handler: async (ctx, input) => {
    const userId = userOf(ctx);
    const row = await lockEnvelope(ctx, input.envelopeId);
    assertCanActOnMeetingMinutesEnvelope(ctx, row, userId);
    assertEditableDraft(row);
    if (input.expectedVersion !== undefined && row.version !== input.expectedVersion) {
      throw new DomainError('SIGN_VERSION_CONFLICT', 409, 'Envelope was modified concurrently', { version: row.version });
    }
    const nextExpiresAt =
      input.expiresAt === undefined ? row.expires_at : input.expiresAt === null ? null : new Date(input.expiresAt);
    if (input.expiresAt !== undefined) {
      assertValidEnvelopeExpiry(nextExpiresAt, ctx.now);
    }
    const nextTitle = input.title ?? row.title;
    const nextSubject = input.subject === undefined ? row.subject : input.subject;
    const nextMessage = input.message === undefined ? row.message : input.message;
    const nextRoutingMode = input.routingMode ?? row.routing_mode;
    const nextAutoRemind = input.autoRemindBeforeExpiry ?? row.auto_remind_before_expiry;
    const nextAllowDelegation = input.allowDelegation ?? row.allow_delegation;
    if (
      input.sellerContact !== undefined &&
      input.sellerContact !== null &&
      (row.source_kind === 'hr_contract' || row.source_kind === 'meeting_minutes')
    ) {
      throw new DomainError(
        'SIGN_INVALID_SOURCE',
        422,
        'Public seller contact details cannot be attached to confidential HR or meeting minutes envelopes',
      );
    }
    const sanitizedSellerContact =
      input.sellerContact === undefined
        ? undefined
        : input.sellerContact === null
          ? null
          : sanitizeSignSellerContact(input.sellerContact);
    if (input.sellerContact !== undefined && input.sellerContact !== null) {
      const rawPhone = typeof input.sellerContact.phone === 'string' ? input.sellerContact.phone.trim() : '';
      const rawZalo = typeof input.sellerContact.zaloUrl === 'string' ? input.sellerContact.zaloUrl.trim() : '';
      const rawEmail = typeof input.sellerContact.email === 'string' ? input.sellerContact.email.trim() : '';
      const checked = sanitizedSellerContact;
      if (
        checked === undefined ||
        checked === null ||
        (rawPhone && !checked.phone) ||
        (rawZalo && !checked.zaloUrl) ||
        (rawEmail && !checked.email)
      ) {
        throw new DomainError(
          'SIGN_INVALID_SELLER_CONTACT',
          422,
          'Invalid seller contact details: provide a valid role, phone, email, or https://zalo.me/ URL',
        );
      }
    }
    const nextSellerContactJson =
      sanitizedSellerContact === undefined
        ? undefined
        : sanitizedSellerContact === null
          ? null
          : JSON.stringify(sanitizedSellerContact);
    const currentSellerContactJson =
      row.seller_contact_json === null || row.seller_contact_json === undefined
        ? null
        : JSON.stringify(sanitizeSignSellerContact(row.seller_contact_json));
    const changed: string[] = [];
    if (nextTitle !== row.title) changed.push('title');
    if (nextSubject !== row.subject) changed.push('subject');
    if (nextMessage !== row.message) changed.push('message');
    if (nextRoutingMode !== row.routing_mode) changed.push('routing_mode');
    if (nextAllowDelegation !== row.allow_delegation) changed.push('allow_delegation');
    if (input.expiresAt !== undefined) {
      const oldIso = row.expires_at ? new Date(row.expires_at).toISOString() : null;
      const newIso = nextExpiresAt ? nextExpiresAt.toISOString() : null;
      if (oldIso !== newIso) changed.push('expires_at');
    }
    if (nextAutoRemind !== row.auto_remind_before_expiry) changed.push('auto_remind_before_expiry');
    if (nextSellerContactJson !== undefined && nextSellerContactJson !== currentSellerContactJson) {
      changed.push('seller_contact_json');
    }
    if (changed.length === 0) {
      ctx.audit({ envelopeId: row.id, changed: [], version: row.version });
      return { envelopeId: row.id, version: row.version };
    }
    const nextVersion = row.version + 1;
    await ctx.trx
      .updateTable('ludy_sign.envelope')
      .set({
        title: nextTitle,
        subject: nextSubject,
        message: nextMessage,
        routing_mode: nextRoutingMode,
        allow_delegation: nextAllowDelegation,
        expires_at: nextExpiresAt,
        auto_remind_before_expiry: nextAutoRemind,
        ...(nextSellerContactJson !== undefined ? { seller_contact_json: nextSellerContactJson } : {}),
        version: nextVersion,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    await appendSigningEvent(ctx.trx, {
      orgId: ctx.orgId,
      envelopeId: row.id,
      eventType: 'envelope_updated',
      actorType: 'user',
      actorId: userId,
      actorLabel: actorLabelOf(ctx),
      documentSha256: row.source_sha256,
      payloadJson: { changed, version: nextVersion },
      occurredAt: ctx.now,
    });
    ctx.audit({ envelopeId: row.id, changed, version: nextVersion });
    return { envelopeId: row.id, version: nextVersion };
  },
});

const zSignerAdd = z.strictObject({
  envelopeId: zId,
  routingOrder: z.number().int().min(1).max(100).optional(),
  signerRole: z.enum(SIGN_SIGNER_ROLES).default('signer'),
  roleLabel: z.string().trim().min(1).max(100).optional(),
  name: z.string().trim().min(1).max(200),
  email: z.email().max(254).nullable().optional(),
  phone: z.string().trim().min(6).max(32).nullable().optional(),
  deliveryMode: z.enum(SIGN_DELIVERY_MODES).default('link'),
  requireEmailOtp: z.boolean().default(false),
  passcode: z
    .string()
    .trim()
    .min(4, 'Passcode must be 4 to 12 characters')
    .max(12, 'Passcode must be 4 to 12 characters')
    .refine((v) => !v.includes('\u0000'), 'NUL characters are not permitted')
    .nullable()
    .optional(),
  passcodeHint: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .refine((v) => !v.includes('\u0000'), 'NUL characters are not permitted')
    .nullable()
    .optional(),
});

export const signerAdd = defineCommand({
  name: 'sign.signer.add',
  input: zSignerAdd,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'signer', [
      'org_id',
      'envelope_id',
      'routing_order',
      'signer_role',
      'role_label',
      'name',
      'email',
      'phone',
      'delivery_mode',
      'require_email_otp',
      'passcode_hash',
      'passcode_hint',
      'status',
      'created_at',
      'updated_at',
    ]),
    ENVELOPE_VERSION_WRITE,
    SIGNING_EVENT_WRITE,
  ],
  handler: async (ctx, input) => {
    const userId = userOf(ctx);
    const row = await lockEnvelope(ctx, input.envelopeId);
    assertCanActOnMeetingMinutesEnvelope(ctx, row, userId);
    assertEditableDraft(row);
    const normalizedEmail = input.email ? input.email.trim().toLowerCase() : null;
    if ((input.deliveryMode === 'email' || input.requireEmailOtp) && !normalizedEmail) {
      throw new DomainError('SIGN_EMAIL_REQUIRED', 422, 'Email address is required for email delivery or email OTP');
    }
    if (input.signerRole === 'cc' && input.requireEmailOtp) {
      throw new DomainError('SIGN_INVALID_SIGNER', 422, 'CC recipients cannot require email OTP');
    }
    const rawPasscode = input.passcode ?? null;
    const passcodeHint = rawPasscode ? (input.passcodeHint ?? null) : null;
    if (input.signerRole === 'cc' && rawPasscode) {
      throw new DomainError('SIGN_INVALID_SIGNER', 422, 'CC recipients cannot require a passcode');
    }
    const passcodeHash = rawPasscode ? await hashSignPasscode(rawPasscode) : null;
    const existing = await ctx.trx
      .selectFrom('ludy_sign.signer')
      .select(['id', 'routing_order'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', row.id)
      .execute();
    if (existing.length >= EXTRACT_LIMITS.maxPdfSealSigners) {
      throw new DomainError(
        'SIGN_SIGNER_LIMIT',
        409,
        `An envelope can have at most ${EXTRACT_LIMITS.maxPdfSealSigners} signers`,
      );
    }
    const routingOrder = input.routingOrder ?? nextDefaultRoutingOrder(existing);
    const defaultRoleLabel =
      input.signerRole === 'approver' ? 'Approver' : input.signerRole === 'cc' ? 'CC' : 'Signer';
    const roleLabel = input.roleLabel ?? defaultRoleLabel;

    const signer = await ctx.trx
      .insertInto('ludy_sign.signer')
      .values({
        org_id: ctx.orgId,
        envelope_id: row.id,
        routing_order: routingOrder,
        signer_role: input.signerRole,
        role_label: roleLabel,
        name: input.name,
        email: normalizedEmail,
        phone: input.phone ?? null,
        delivery_mode: input.deliveryMode,
        require_email_otp: input.requireEmailOtp,
        passcode_hash: passcodeHash,
        passcode_hint: passcodeHint,
        status: 'waiting',
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id', 'routing_order', 'signer_role', 'status'])
      .executeTakeFirstOrThrow();

    await ctx.trx
      .updateTable('ludy_sign.envelope')
      .set({ version: row.version + 1, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    await appendSigningEvent(ctx.trx, {
      orgId: ctx.orgId,
      envelopeId: row.id,
      signerId: signer.id,
      eventType: 'signer_added',
      actorType: 'user',
      actorId: userId,
      actorLabel: actorLabelOf(ctx),
      documentSha256: row.source_sha256,
      payloadJson: {
        routingOrder: signer.routing_order,
        signerRole: signer.signer_role,
        deliveryMode: input.deliveryMode,
        requireEmailOtp: input.requireEmailOtp,
        hasPasscode: passcodeHash !== null,
      },
      occurredAt: ctx.now,
    });
    ctx.audit({ envelopeId: row.id, signerId: signer.id, signerRole: signer.signer_role, routingOrder });
    return {
      envelopeId: row.id,
      signerId: signer.id,
      routingOrder: signer.routing_order,
      status: signer.status,
      version: row.version + 1,
    };
  },
});

const signerRemove = defineCommand({
  name: 'sign.signer.remove',
  input: z.strictObject({
    envelopeId: zId,
    signerId: zId,
    onlyIfNoFields: z.boolean().optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'field', ['id']),
    tableWrite(signManifest.tables, 'ludy_sign', 'signer', ['id']),
    ENVELOPE_VERSION_WRITE,
    SIGNING_EVENT_WRITE,
  ],
  handler: async (ctx, input) => {
    const userId = userOf(ctx);
    const row = await lockEnvelope(ctx, input.envelopeId);
    assertCanActOnMeetingMinutesEnvelope(ctx, row, userId);
    assertEditableDraft(row);
    const existing = await ctx.trx
      .selectFrom('ludy_sign.signer')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', row.id)
      .where('id', '=', input.signerId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw new DomainError('SIGN_SIGNER_NOT_FOUND', 404, 'Signer not found on envelope');

    if (input.onlyIfNoFields === true) {
      const assignedField = await ctx.trx
        .selectFrom('ludy_sign.field')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', row.id)
        .where('signer_id', '=', input.signerId)
        .limit(1)
        .executeTakeFirst();
      if (assignedField) {
        throw new DomainError(
          'SIGN_SIGNER_HAS_FIELDS',
          409,
          'Cannot remove signer while signing fields are assigned to them',
        );
      }
    }

    await ctx.trx
      .deleteFrom('ludy_sign.field')
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', row.id)
      .where('signer_id', '=', input.signerId)
      .execute();

    await ctx.trx
      .deleteFrom('ludy_sign.signer')
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', row.id)
      .where('id', '=', input.signerId)
      .execute();

    await ctx.trx
      .updateTable('ludy_sign.envelope')
      .set({ version: row.version + 1, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    await appendSigningEvent(ctx.trx, {
      orgId: ctx.orgId,
      envelopeId: row.id,
      signerId: null,
      eventType: 'signer_removed',
      actorType: 'user',
      actorId: userId,
      actorLabel: actorLabelOf(ctx),
      documentSha256: row.source_sha256,
      payloadJson: { removedSignerId: input.signerId },
      occurredAt: ctx.now,
    });
    ctx.audit({ envelopeId: row.id, signerId: input.signerId });
    return { envelopeId: row.id, removedSignerId: input.signerId, version: row.version + 1 };
  },
});

const zSignerReorder = z.strictObject({
  envelopeId: zId,
  orders: z
    .array(z.strictObject({ signerId: zId, routingOrder: z.number().int().min(1).max(100) }))
    .min(1)
    .max(EXTRACT_LIMITS.maxPdfSealSigners),
});

const signerReorder = defineCommand({
  name: 'sign.signer.reorder',
  input: zSignerReorder,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'signer', ['routing_order', 'updated_at']),
    ENVELOPE_VERSION_WRITE,
    SIGNING_EVENT_WRITE,
  ],
  handler: async (ctx, input) => {
    const userId = userOf(ctx);
    const row = await lockEnvelope(ctx, input.envelopeId);
    assertCanActOnMeetingMinutesEnvelope(ctx, row, userId);
    assertEditableDraft(row);

    const seenIds = new Set<string>();
    for (const item of input.orders) {
      if (seenIds.has(item.signerId)) {
        throw new DomainError('SIGN_DUPLICATE_SIGNER', 422, 'Duplicate signerId in reorder list');
      }
      seenIds.add(item.signerId);
    }
    const existing = await ctx.trx
      .selectFrom('ludy_sign.signer')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', row.id)
      .forUpdate()
      .execute();
    const validIds = new Set(existing.map((s) => s.id));
    for (const item of input.orders) {
      if (!validIds.has(item.signerId)) {
        throw new DomainError('SIGN_SIGNER_NOT_FOUND', 404, `Signer ${item.signerId} not found on envelope`);
      }
    }
    for (const item of input.orders) {
      await ctx.trx
        .updateTable('ludy_sign.signer')
        .set({ routing_order: item.routingOrder, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', row.id)
        .where('id', '=', item.signerId)
        .execute();
    }
    await ctx.trx
      .updateTable('ludy_sign.envelope')
      .set({ version: row.version + 1, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    await appendSigningEvent(ctx.trx, {
      orgId: ctx.orgId,
      envelopeId: row.id,
      eventType: 'signers_reordered',
      actorType: 'user',
      actorId: userId,
      actorLabel: actorLabelOf(ctx),
      documentSha256: row.source_sha256,
      payloadJson: { count: input.orders.length },
      occurredAt: ctx.now,
    });
    ctx.audit({ envelopeId: row.id, updatedCount: input.orders.length });
    return { envelopeId: row.id, version: row.version + 1 };
  },
});

const zFieldItem = z
  .strictObject({
    documentId: zId.nullable().optional(),
    signerId: zId,
    fieldKey: zSignFieldKey.nullable().optional(),
    fieldType: z.enum(SIGN_FIELD_TYPES),
    pageNumber: z.number().int().min(1).max(EXTRACT_LIMITS.maxPdfSignPages),
    xNorm: zNormMin0,
    yNorm: zNormMin0,
    wNorm: zNormSpan,
    hNorm: zNormSpan,
    label: z.string().trim().min(1).max(120).nullable().optional(),
    required: z.boolean().default(true),
    proposedByAi: z.boolean().default(false),
    fontSizePt: z.number().int().min(6).max(36).nullable().optional(),
    options: zSignFieldOptionsValue.nullable().optional(),
    condition: zSignFieldCondition.nullable().optional(),
    formula: zSignFieldFormula.nullable().optional(),
    validation: zSignFieldValidation.nullable().optional(),
    prefillValue: z.string().trim().max(500).nullable().optional(),
  })
  .superRefine((item, issueCtx) => {
    const isChoice = item.fieldType === 'dropdown' || item.fieldType === 'radio';
    if (isChoice) {
      if (!Array.isArray(item.options) || item.options.length === 0) {
        issueCtx.addIssue({ code: 'custom', path: ['options'], message: 'dropdown and radio fields require at least one option' });
      }
    } else if (item.fieldType === 'pricing_table') {
      if (!item.options || Array.isArray(item.options) || !zSignPricingTableConfig.safeParse(item.options).success) {
        issueCtx.addIssue({
          code: 'custom',
          path: ['options'],
          message: 'pricing_table fields require a valid pricing table configuration',
        });
      }
    } else if (item.options !== undefined && item.options !== null) {
      issueCtx.addIssue({
        code: 'custom',
        path: ['options'],
        message: 'options are only valid on dropdown, radio, and pricing_table fields',
      });
    }
    if (item.condition !== undefined && item.condition !== null && SIGN_UNCONDITIONAL_FIELD_TYPES.has(item.fieldType)) {
      issueCtx.addIssue({
        code: 'custom',
        path: ['condition'],
        message: 'Conditional visibility is not allowed on signature, stamp, or initials fields',
      });
    }
    if (item.fieldType === 'formula') {
      if (!item.formula) {
        issueCtx.addIssue({ code: 'custom', path: ['formula'], message: 'Formula fields require a formula definition' });
      }
    } else if (item.formula !== undefined && item.formula !== null) {
      issueCtx.addIssue({ code: 'custom', path: ['formula'], message: 'Only formula fields may define a formula' });
    }
    if (item.validation !== undefined && item.validation !== null && item.fieldType !== 'text') {
      issueCtx.addIssue({ code: 'custom', path: ['validation'], message: 'Text validation is only allowed on text fields' });
    }
    if (item.fieldType !== 'text' && item.prefillValue !== undefined && item.prefillValue !== null) {
      issueCtx.addIssue({
        code: 'custom',
        path: ['prefillValue'],
        message: 'prefillValue is only valid on text fields',
      });
    }
    const x = toMicroNorm(item.xNorm);
    const y = toMicroNorm(item.yNorm);
    const w = toMicroNorm(item.wNorm);
    const h = toMicroNorm(item.hNorm);
    if (x < 0 || x >= NORM_SCALE) {
      issueCtx.addIssue({ code: 'custom', path: ['xNorm'], message: 'xNorm rounds outside [0, 1)' });
    }
    if (y < 0 || y >= NORM_SCALE) {
      issueCtx.addIssue({ code: 'custom', path: ['yNorm'], message: 'yNorm rounds outside [0, 1)' });
    }
    if (w < 1 || w > NORM_SCALE) {
      issueCtx.addIssue({ code: 'custom', path: ['wNorm'], message: 'wNorm rounds outside (0, 1]' });
    }
    if (h < 1 || h > NORM_SCALE) {
      issueCtx.addIssue({ code: 'custom', path: ['hNorm'], message: 'hNorm rounds outside (0, 1]' });
    }
    if (x + w > NORM_SCALE) {
      issueCtx.addIssue({ code: 'custom', path: ['wNorm'], message: 'xNorm + wNorm must be <= 1' });
    }
    if (y + h > NORM_SCALE) {
      issueCtx.addIssue({ code: 'custom', path: ['hNorm'], message: 'yNorm + hNorm must be <= 1' });
    }
  });

const zFieldSet = z
  .strictObject({
    envelopeId: zId,
    fields: z.array(zFieldItem).max(EXTRACT_LIMITS.maxPdfSealFields),
  })
  .superRefine((input, issueCtx) => {
    const imageCount = input.fields.filter((f) => f.fieldType === 'image').length;
    if (imageCount > SIGN_MAX_IMAGE_FIELDS) {
      issueCtx.addIssue({
        code: 'custom',
        path: ['fields'],
        message: `At most ${SIGN_MAX_IMAGE_FIELDS} inline image fields are allowed per envelope`,
      });
    }
  });

export const fieldSet = defineCommand({
  name: 'sign.field.set',
  input: zFieldSet,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'field', [
      'org_id',
      'envelope_id',
      'document_id',
      'signer_id',
      'field_type',
      'page_number',
      'x_norm',
      'y_norm',
      'w_norm',
      'h_norm',
      'label',
      'required',
      'proposed_by_ai',
      'font_size_pt',
      'options_json',
      'field_key',
      'condition_json',
      'formula_json',
      'validation_json',
      'created_at',
      'updated_at',
    ]),
    ENVELOPE_VERSION_WRITE,
    SIGNING_EVENT_WRITE,
  ],
  handler: async (ctx, input) => {
    const userId = userOf(ctx);
    const row = await lockEnvelope(ctx, input.envelopeId);
    assertCanActOnMeetingMinutesEnvelope(ctx, row, userId);
    assertEditableDraft(row);
    if (row.inspect_status === 'failed') {
      throw new DomainError('SIGN_INSPECT_FAILED', 409, 'Cannot place fields on a document whose PDF inspection failed');
    }

    const packetDocs = await ctx.trx
      .selectFrom('ludy_sign.envelope_document')
      .select(['id', 'doc_index', 'inspect_status', 'page_count', 'packet_role'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', row.id)
      .orderBy('doc_index', 'asc')
      .orderBy('id', 'asc')
      .forShare()
      .execute();
    const docById = new Map(packetDocs.map((d) => [d.id, d]));
    const firstDoc = packetDocs[0] ?? null;

    const signers = await ctx.trx
      .selectFrom('ludy_sign.signer')
      .select(['id', 'signer_role', 'routing_order'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', row.id)
      .forShare()
      .execute();
    const signerRoleById = new Map(signers.map((s) => [s.id, s.signer_role]));
    const signerOrderById = new Map(signers.map((s) => [s.id, s.routing_order]));

    for (const f of input.fields) {
      const role = signerRoleById.get(f.signerId);
      if (!role) {
        throw new DomainError('SIGN_SIGNER_NOT_FOUND', 404, `Signer ${f.signerId} not found on envelope`);
      }
      if (role === 'cc') {
        throw new DomainError('SIGN_INVALID_FIELD', 422, 'Fields cannot be assigned to CC recipients');
      }
      const targetDocId = f.documentId ?? null;
      if (targetDocId !== null) {
        const targetDoc = docById.get(targetDocId);
        if (!targetDoc) {
          throw new DomainError('SIGN_DOCUMENT_NOT_FOUND', 404, `Document ${targetDocId} does not belong to envelope ${row.id}`);
        }
        if (targetDoc.packet_role === 'intro_deck') {
          throw new DomainError(
            'SIGN_INVALID_FIELD',
            422,
            'Read-only intro deck documents cannot hold signer fields',
          );
        }
        if (targetDoc.inspect_status === 'failed') {
          throw new DomainError('SIGN_INSPECT_FAILED', 409, 'Cannot place fields on a packet document whose inspection failed');
        }
        if (targetDoc.page_count !== null && f.pageNumber > targetDoc.page_count) {
          throw new DomainError(
            'SIGN_FIELD_OUT_OF_BOUNDS',
            422,
            `Field pageNumber ${f.pageNumber} exceeds document page count ${targetDoc.page_count}`,
          );
        }
      } else {
        if (firstDoc?.packet_role === 'intro_deck') {
          throw new DomainError(
            'SIGN_INVALID_FIELD',
            422,
            'Read-only intro deck documents cannot hold signer fields',
          );
        }
        const effectivePages = firstDoc ? firstDoc.page_count : row.page_count;
        if (effectivePages !== null && f.pageNumber > effectivePages) {
          throw new DomainError(
            'SIGN_FIELD_OUT_OF_BOUNDS',
            422,
            `Field pageNumber ${f.pageNumber} exceeds document page count ${effectivePages}`,
          );
        }
      }
    }

    const logicCheck = validateSignFieldLogicGraph(
      input.fields.map((f) => ({
        fieldKey: f.fieldKey ?? null,
        fieldType: f.fieldType,
        ownerId: f.signerId,
        routingOrder: signerOrderById.get(f.signerId) ?? 1,
        condition: f.condition ?? null,
        formula: f.formula ?? null,
      })),
      { routingMode: row.routing_mode },
    );
    if (!logicCheck.ok) {
      throw new DomainError('SIGN_INVALID_FIELD', 422, logicCheck.errors[0] ?? 'Invalid field logic');
    }

    const existingTextDefaults = await ctx.trx
      .selectFrom('ludy_sign.field')
      .select(['signer_id', 'label', 'value_text'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', row.id)
      .where('field_type', '=', 'text')
      .where('filled_at', 'is', null)
      .where('label', 'is not', null)
      .where('value_text', 'is not', null)
      .execute();

    await ctx.trx
      .deleteFrom('ludy_sign.field')
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', row.id)
      .execute();

    const fieldIds: string[] = [];
    if (input.fields.length > 0) {
      const inserted = await ctx.trx
        .insertInto('ludy_sign.field')
        .values(
          input.fields.map((f) => ({
            org_id: ctx.orgId,
            envelope_id: row.id,
            document_id: f.documentId ?? firstDoc?.id ?? null,
            signer_id: f.signerId,
            field_type: f.fieldType,
            page_number: f.pageNumber,
            x_norm: formatMicroNorm(toMicroNorm(f.xNorm)),
            y_norm: formatMicroNorm(toMicroNorm(f.yNorm)),
            w_norm: formatMicroNorm(toMicroNorm(f.wNorm)),
            h_norm: formatMicroNorm(toMicroNorm(f.hNorm)),
            label: f.label ?? null,
            required: f.required,
            proposed_by_ai: f.proposedByAi,
            font_size_pt: f.fontSizePt ?? null,
            options_json: serializeFieldOptionsForType(f.fieldType, f.options),
            field_key: f.fieldKey ?? null,
            condition_json: serializeFieldCondition(f.fieldType, f.condition),
            formula_json: serializeFieldFormula(f.fieldType, f.formula),
            validation_json: serializeFieldValidation(f.fieldType, f.validation),
            created_at: ctx.now,
            updated_at: ctx.now,
          })),
        )
        .returning('id')
        .execute();
      for (const item of inserted) fieldIds.push(item.id);

      const existingDefaultBySignerAndLabel = new Map<string, string>();
      for (const d of existingTextDefaults) {
        if (d.label && d.value_text) {
          const key = `${d.signer_id}\0${d.label}`;
          if (!existingDefaultBySignerAndLabel.has(key)) {
            existingDefaultBySignerAndLabel.set(key, d.value_text);
          }
        }
      }

      const textDefaultsToApply: Array<{
        fieldId: string;
        signerId: string;
        label: string | null;
        valueText: string;
      }> = [];
      for (let i = 0; i < input.fields.length; i += 1) {
        const f = input.fields[i]!;
        const insertedRow = inserted[i];
        if (!insertedRow || f.fieldType !== 'text') continue;
        if (f.prefillValue !== undefined) {
          if (f.prefillValue !== null && f.prefillValue.length > 0) {
            textDefaultsToApply.push({
              fieldId: insertedRow.id,
              signerId: f.signerId,
              label: f.label ?? null,
              valueText: f.prefillValue,
            });
          }
        } else if (f.label) {
          const existingVal = existingDefaultBySignerAndLabel.get(`${f.signerId}\0${f.label}`);
          if (existingVal) {
            textDefaultsToApply.push({
              fieldId: insertedRow.id,
              signerId: f.signerId,
              label: f.label,
              valueText: existingVal,
            });
          }
        }
      }

      if (textDefaultsToApply.length > 0) {
        await sql`
          SELECT ludy_sign.preserve_draft_field_text_defaults(
            ${row.id}::uuid,
            ${JSON.stringify(textDefaultsToApply)}::jsonb
          )
        `.execute(ctx.trx);
      }
    }

    await ctx.trx
      .updateTable('ludy_sign.envelope')
      .set({ version: row.version + 1, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    await appendSigningEvent(ctx.trx, {
      orgId: ctx.orgId,
      envelopeId: row.id,
      eventType: 'fields_set',
      actorType: 'user',
      actorId: userId,
      actorLabel: actorLabelOf(ctx),
      documentSha256: row.source_sha256,
      payloadJson: { count: fieldIds.length },
      occurredAt: ctx.now,
    });
    ctx.audit({ envelopeId: row.id, count: fieldIds.length });
    return { envelopeId: row.id, fieldIds, version: row.version + 1 };
  },
});

const envelopeSend = defineCommand({
  name: 'sign.envelope.send',
  input: zSignEnvelopeSendInput,
  risk: 'R2',
  sideEffect: 'external',
  access: WRITERS,
  // Returns raw one-time signing tokens; disallow idempotency replay storage so plaintext tokens are never persisted.
  noIdempotency: true,
  target,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope', [
      'status',
      'sent_at',
      'version',
      'updated_at',
      'scheduled_send_at',
      'scheduled_by',
      'scheduled_content_hash',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'signer', ['status', 'updated_at']),
    SIGNING_TOKEN_WRITE,
    SIGNING_OTP_INVALIDATE_WRITE,
    SIGNING_EVENT_WRITE,
    MAIL_MESSAGE_WRITE,
    WEBHOOK_DELIVERY_ENQUEUE_WRITE,
    ENVELOPE_DEPOSIT_FREEZE_WRITE,
  ],
  handler: async (ctx, input) => {
    const userId = userOf(ctx);
    const row = await lockEnvelope(ctx, input.envelopeId);
    assertCanActOnMeetingMinutesEnvelope(ctx, row, userId);
    assertDraft(row.status);
    if (input.expectedVersion !== undefined && row.version !== input.expectedVersion) {
      throw new DomainError('SIGN_VERSION_CONFLICT', 409, 'Envelope was modified concurrently', { version: row.version });
    }
    if (input.requireScheduledSend === true && row.scheduled_send_at === null) {
      throw new DomainError('SIGN_VERSION_CONFLICT', 409, 'Scheduled send was cancelled concurrently', {
        version: row.version,
      });
    }
    if (input.expectedScheduledSendAt !== undefined) {
      const expectedMs = Date.parse(input.expectedScheduledSendAt);
      const actualMs = row.scheduled_send_at !== null ? new Date(row.scheduled_send_at).getTime() : Number.NaN;
      if (row.scheduled_send_at === null || !Number.isFinite(expectedMs) || actualMs !== expectedMs) {
        throw new DomainError('SIGN_VERSION_CONFLICT', 409, 'Scheduled send changed concurrently', {
          version: row.version,
        });
      }
    }
    // The minutes this envelope was made for must still be the published ones (#4532).
    await assertMeetingMinutesCurrent(ctx, row);
    // Sending now replaces a pending scheduled send (Slice 81, #8503): the sweep must never send it again.
    // If the send below is refused the transaction rolls back and the schedule stays as it was.
    if (row.scheduled_send_at !== null) {
      await ctx.trx
        .updateTable('ludy_sign.envelope')
        .set({ scheduled_send_at: null, scheduled_by: null, scheduled_content_hash: null })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.id)
        .execute();
    }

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

    return sendDraftEnvelope(ctx, { envelope: row, signers, fields, userId });
  },
});

const signerCreateLink = defineCommand({
  name: 'sign.signer.create_link',
  input: z.strictObject({
    envelopeId: zId,
    signerId: zId,
    expiresInHours: z.number().int().min(1).max(SIGN_MAX_LINK_HOURS).default(DEFAULT_LINK_TTL_HOURS),
  }),
  risk: 'R2',
  sideEffect: 'internal',
  access: WRITERS,
  // Returns raw one-time signing tokens; disallow idempotency replay storage so plaintext tokens are never persisted.
  noIdempotency: true,
  target,
  writes: [SIGNING_TOKEN_WRITE, SIGNING_OTP_INVALIDATE_WRITE, SIGNING_EVENT_WRITE],
  handler: async (ctx, input) => {
    const userId = userOf(ctx);
    const row = await lockEnvelope(ctx, input.envelopeId);
    if (row.created_by !== userId && ctx.role !== 'owner' && ctx.role !== 'admin') {
      throw new DomainError(
        'SIGN_FORBIDDEN',
        403,
        'Only the envelope creator, owner, or admin can issue or rotate signing links',
      );
    }
    if (row.status !== 'sent' && row.status !== 'in_progress') {
      throw new DomainError('SIGN_ENVELOPE_NOT_ACTIVE', 409, 'Links can only be minted while envelope is sent or in progress');
    }
    if (row.expires_at !== null && new Date(row.expires_at).getTime() <= ctx.now.getTime()) {
      throw new DomainError('SIGN_ENVELOPE_EXPIRED', 409, 'Envelope has expired');
    }

    const signer = await ctx.trx
      .selectFrom('ludy_sign.signer')
      .select(['id', 'signer_role', 'status', 'user_id'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', row.id)
      .where('id', '=', input.signerId)
      .forUpdate()
      .executeTakeFirst();
    if (!signer) throw new DomainError('SIGN_SIGNER_NOT_FOUND', 404, 'Signer not found on envelope');
    if (signer.user_id !== null && signer.user_id !== userId) {
      throw new DomainError(
        'SIGN_FORBIDDEN',
        403,
        'Only the assigned internal countersigner can mint a link for this signer',
      );
    }
    if (signer.signer_role === 'cc') {
      throw new DomainError('SIGN_INVALID_SIGNER', 422, 'Signing links cannot be minted for CC recipients');
    }
    if (signer.status !== 'pending' && signer.status !== 'viewed') {
      throw new DomainError('SIGN_SIGNER_NOT_DUE', 409, 'Signer is not currently awaiting signature');
    }

    const baseNowMs = ctx.now.getTime();
    const requestedExpiry = new Date(baseNowMs + input.expiresInHours * 3_600_000);
    const expiresAt =
      row.expires_at && new Date(row.expires_at).getTime() < requestedExpiry.getTime()
        ? new Date(row.expires_at)
        : requestedExpiry;

    const rawToken = generateRawSigningToken();
    const tokenHash = hashSigningToken(rawToken);
    const { rows: minted } = await sql<{ id: string }>`
      SELECT ludy_sign.mint_signing_token(
        ${row.id}::uuid,
        ${signer.id}::uuid,
        ${tokenHash},
        ${expiresAt}::timestamptz
      ) AS id
    `.execute(ctx.trx);
    const tokenId = minted[0]?.id;
    if (!tokenId) throw new Error('mint_signing_token returned no id');

    await appendSigningEvent(ctx.trx, {
      orgId: ctx.orgId,
      envelopeId: row.id,
      signerId: signer.id,
      eventType: 'link_created',
      actorType: 'user',
      actorId: userId,
      actorLabel: actorLabelOf(ctx),
      documentSha256: row.source_sha256,
      payloadJson: { tokenId, expiresAt: expiresAt.toISOString() },
      occurredAt: ctx.now,
    });
    ctx.audit({ envelopeId: row.id, signerId: signer.id, tokenId });
    return {
      envelopeId: row.id,
      signerId: signer.id,
      tokenId,
      token: rawToken,
      expiresAt: expiresAt.toISOString(),
    };
  },
});

const signerStartSelfSign = defineCommand({
  name: 'sign.signer.start_self_sign',
  input: z.strictObject({
    envelopeId: zId,
    signerId: zId,
  }),
  risk: 'R2',
  sideEffect: 'internal',
  access: WRITERS,
  // Returns raw single-use signing token once; disallow idempotency replay storage so plaintext tokens are never persisted.
  noIdempotency: true,
  target,
  writes: [SIGNING_TOKEN_WRITE, SIGNING_OTP_INVALIDATE_WRITE, SIGNING_EVENT_WRITE],
  handler: async (ctx, input) => {
    const userId = userOf(ctx);
    const activeWriter = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select('role')
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', userId)
      .where('role', 'in', ['owner', 'admin', 'member'])
      .executeTakeFirst();
    if (!activeWriter) {
      throw new DomainError('SIGN_FORBIDDEN', 403, 'Only active organization writers can start self-signing');
    }
    const row = await lockEnvelope(ctx, input.envelopeId);
    assertCanActOnMeetingMinutesEnvelope(ctx, row, userId);

    if (row.inspect_status !== 'passed') {
      throw new DomainError('SIGN_DOCUMENT_NOT_INSPECTED', 409, 'Document inspection has not passed yet');
    }
    if (row.status !== 'sent' && row.status !== 'in_progress') {
      throw new DomainError(
        'SIGN_ENVELOPE_NOT_ACTIVE',
        409,
        'Countersigning links can only be started while envelope is sent or in progress',
      );
    }
    if (row.expires_at !== null && new Date(row.expires_at).getTime() <= ctx.now.getTime()) {
      throw new DomainError('SIGN_ENVELOPE_EXPIRED', 409, 'Envelope has expired');
    }

    const signer = await ctx.trx
      .selectFrom('ludy_sign.signer')
      .select(['id', 'signer_role', 'status', 'user_id'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', row.id)
      .where('id', '=', input.signerId)
      .forUpdate()
      .executeTakeFirst();
    if (!signer) throw new DomainError('SIGN_SIGNER_NOT_FOUND', 404, 'Signer not found on envelope');
    if (signer.user_id !== userId) {
      throw new DomainError(
        'SIGN_FORBIDDEN',
        403,
        'Only the assigned internal countersigner can start self-signing',
      );
    }
    if (signer.signer_role === 'cc') {
      throw new DomainError('SIGN_INVALID_SIGNER', 422, 'Signing links cannot be minted for CC recipients');
    }
    if (signer.status !== 'pending' && signer.status !== 'viewed') {
      throw new DomainError('SIGN_SIGNER_NOT_DUE', 409, 'Signer is not currently awaiting signature');
    }

    const baseNowMs = ctx.now.getTime();
    const requestedExpiry = new Date(baseNowMs + DEFAULT_LINK_TTL_HOURS * 3_600_000);
    const expiresAt =
      row.expires_at && new Date(row.expires_at).getTime() < requestedExpiry.getTime()
        ? new Date(row.expires_at)
        : requestedExpiry;

    const rawToken = generateRawSigningToken();
    const tokenHash = hashSigningToken(rawToken);
    const { rows: minted } = await sql<{ id: string }>`
      SELECT ludy_sign.mint_signing_token(
        ${row.id}::uuid,
        ${signer.id}::uuid,
        ${tokenHash},
        ${expiresAt}::timestamptz
      ) AS id
    `.execute(ctx.trx);
    const tokenId = minted[0]?.id;
    if (!tokenId) throw new Error('mint_signing_token returned no id');

    await appendSigningEvent(ctx.trx, {
      orgId: ctx.orgId,
      envelopeId: row.id,
      signerId: signer.id,
      eventType: 'link_created',
      actorType: 'user',
      actorId: userId,
      actorLabel: actorLabelOf(ctx),
      documentSha256: row.source_sha256,
      payloadJson: { tokenId, expiresAt: expiresAt.toISOString(), selfSign: true },
      occurredAt: ctx.now,
    });
    ctx.audit({ envelopeId: row.id, signerId: signer.id, tokenId, selfSign: true });
    return {
      envelopeId: row.id,
      signerId: signer.id,
      tokenId,
      token: rawToken,
      ceremonyPath: `${SIGN_PAGE_PATH}#${rawToken}`,
      expiresAt: expiresAt.toISOString(),
    };
  },
});

function toCorrectionErrorStatus(status: number | undefined): ErrorStatus {
  if (status === 400 || status === 403 || status === 404 || status === 409 || status === 422 || status === 429) {
    return status;
  }
  return 422;
}

type CorrectRecipientSqlRow =
  | { status: 'not_found'; target: 'envelope' | 'signer' }
  | { status: 'error'; code: string; httpStatus?: number; message?: string }
  | {
      status: 'ok';
      envelopeId: string;
      envelopeTitle: string;
      envelopeExpiresAt: string | null;
      sourceSha256: string;
      version: number;
      signerId: string;
      signerRole: 'signer' | 'approver' | 'cc';
      roleLabel: string;
      signerStatus: SignSignerStatus;
      name: string;
      email: string | null;
      phone: string | null;
      deliveryMode: SignDeliveryMode;
      requireEmailOtp: boolean;
      previousName: string;
      previousEmail: string | null;
      previousPhone: string | null;
      previousDeliveryMode: SignDeliveryMode;
      previousRequireEmailOtp: boolean;
      revokedTokens: number;
      invalidatedOtps: number;
    };

const signerCorrectRecipient = defineCommand({
  name: 'sign.signer.correct_recipient',
  input: zSignSignerCorrectRecipientInput,
  risk: 'R2',
  sideEffect: 'external',
  access: WRITERS,
  // May mint and return a fresh one-time signing link when deliveryMode = 'link'; never store plaintext tokens.
  noIdempotency: true,
  target,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'signer', [
      'name',
      'email',
      'phone',
      'delivery_mode',
      'require_email_otp',
      'passcode_hash',
      'passcode_hint',
      'status',
      'viewed_at',
      'otp_verified_at',
      'token_last_reminded_at',
      'updated_at',
    ]),
    ENVELOPE_VERSION_WRITE,
    SIGNING_TOKEN_WRITE,
    SIGNING_OTP_INVALIDATE_WRITE,
    SIGNING_EVENT_WRITE,
    MAIL_MESSAGE_WRITE,
  ],
  handler: async (ctx, input) => {
    const userId = userOf(ctx);
    await lockEnvelope(ctx, input.envelopeId);
    const targetSigner = await ctx.trx
      .selectFrom('ludy_sign.signer')
      .select(['id', 'user_id'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', input.envelopeId)
      .where('id', '=', input.signerId)
      .forUpdate()
      .executeTakeFirst();
    if (targetSigner && targetSigner.user_id !== null) {
      throw new DomainError(
        'SIGN_FORBIDDEN',
        403,
        'Assigned internal countersigner recipient details cannot be modified',
      );
    }
    const normalizedEmail = input.email ? input.email.trim().toLowerCase() : null;
    const normalizedPhone = input.phone ? input.phone.trim() : null;
    const { rows: sqlRows } = await sql<{ res: CorrectRecipientSqlRow }>`
      SELECT ludy_sign.correct_signer_recipient(
        ${input.envelopeId}::uuid,
        ${input.signerId}::uuid,
        ${input.name},
        ${normalizedEmail},
        ${normalizedPhone},
        ${input.deliveryMode},
        ${input.requireEmailOtp ?? null}::boolean,
        ${ctx.now}::timestamptz
      ) AS res
    `.execute(ctx.trx);
    const res = sqlRows[0]?.res;
    if (!res || res.status === 'not_found') {
      if (res?.status === 'not_found' && res.target === 'signer') {
        throw new DomainError('SIGN_SIGNER_NOT_FOUND', 404, 'Signer not found on envelope');
      }
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    }
    if (res.status === 'error') {
      const status = toCorrectionErrorStatus(res.httpStatus);
      const message = res.message ?? 'Unable to correct recipient';
      if (res.code === 'SIGN_SIGNER_ALREADY_COMPLETED') {
        throw new DomainError('SIGN_SIGNER_ALREADY_COMPLETED', status, message);
      }
      throw new DomainError(res.code, status, message);
    }

    const revokedTokens = Number(res.revokedTokens ?? 0);
    const invalidatedOtps = Number(res.invalidatedOtps ?? 0);
    let mailStatus: 'sending' | 'queued' | 'suppressed' | null = null;
    let issuedLink: IssuedSigningLink | null = null;

    if (res.signerRole !== 'cc' && res.signerStatus === 'pending') {
      if (res.deliveryMode === 'email' && res.email) {
        const [tenant, envSubjectRow] = await Promise.all([
          ctx.trx
            .selectFrom('ludy_kernel.tenant')
            .select('name')
            .where('org_id', '=', ctx.orgId)
            .executeTakeFirstOrThrow(),
          ctx.trx
            .selectFrom('ludy_sign.envelope')
            .select('subject')
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', res.envelopeId)
            .executeTakeFirst(),
        ]);
        const mail = await queueSignInviteEmail(ctx, {
          source: SIGN_CORRECT_INVITE_MAIL_SOURCE,
          templateKey: SIGN_INVITE_MAIL_TEMPLATE,
          orgName: tenant.name,
          envelopeId: res.envelopeId,
          signerId: res.signerId,
          signerRole: res.signerRole === 'approver' ? 'approver' : 'signer',
          to: res.email,
          ...(envSubjectRow?.subject ? { subject: envSubjectRow.subject } : {}),
          docTitle: res.envelopeTitle,
          roleLabel: res.roleLabel,
          expiresAt: res.envelopeExpiresAt,
        });
        mailStatus = mail.status;
      } else {
        const defaultExpiry = new Date(ctx.now.getTime() + DEFAULT_LINK_TTL_HOURS * 3_600_000);
        const tokenExpiresAt = res.envelopeExpiresAt
          ? new Date(Math.min(new Date(res.envelopeExpiresAt).getTime(), defaultExpiry.getTime()))
          : defaultExpiry;
        const rawToken = generateRawSigningToken();
        const tokenHash = hashSigningToken(rawToken);
        const { rows: minted } = await sql<{ id: string }>`
          SELECT ludy_sign.mint_signing_token(
            ${res.envelopeId}::uuid,
            ${res.signerId}::uuid,
            ${tokenHash},
            ${tokenExpiresAt}::timestamptz
          ) AS id
        `.execute(ctx.trx);
        const tokenId = minted[0]?.id;
        if (!tokenId) throw new Error('mint_signing_token returned no id');
        issuedLink = {
          signerId: res.signerId,
          tokenId,
          token: rawToken,
          expiresAt: tokenExpiresAt.toISOString(),
        };
      }
    }

    await appendSigningEvent(ctx.trx, {
      orgId: ctx.orgId,
      envelopeId: res.envelopeId,
      signerId: res.signerId,
      eventType: 'signer_corrected',
      actorType: 'user',
      actorId: userId,
      actorLabel: actorLabelOf(ctx),
      documentSha256: res.sourceSha256,
      payloadJson: {
        previousName: res.previousName,
        previousMaskedEmail: maskEmail(res.previousEmail),
        previousDeliveryMode: res.previousDeliveryMode,
        name: res.name,
        maskedEmail: maskEmail(res.email),
        deliveryMode: res.deliveryMode,
        requireEmailOtp: res.requireEmailOtp,
        revokedTokens,
        mintedLink: issuedLink !== null,
        mailQueued: mailStatus !== null,
      },
      occurredAt: ctx.now,
    });

    ctx.audit({
      envelopeId: input.envelopeId,
      signerId: input.signerId,
      deliveryMode: input.deliveryMode,
      revokedTokens,
      invalidatedOtps,
      mintedLink: issuedLink !== null,
      mailQueued: mailStatus !== null,
    });

    return {
      envelopeId: res.envelopeId,
      signerId: res.signerId,
      status: res.signerStatus,
      deliveryMode: res.deliveryMode,
      version: Number(res.version),
      revokedTokens,
      mailStatus,
      link: issuedLink,
    };
  },
});

const envelopeRemind = defineCommand({
  name: 'sign.envelope.remind',
  input: z.strictObject({
    envelopeId: zId,
    signerId: zId.optional(),
    subject: z.string().max(SIGN_REMIND_SUBJECT_MAX * 2).nullable().optional(),
    message: z.string().max(SIGN_REMIND_MESSAGE_MAX * 2).nullable().optional(),
  }),
  risk: 'R2',
  sideEffect: 'external',
  access: WRITERS,
  target,
  writes: [tableWrite(signManifest.tables, 'ludy_sign', 'signer', ['token_last_reminded_at', 'updated_at']), SIGNING_EVENT_WRITE, MAIL_MESSAGE_WRITE],
  handler: async (ctx, input) => {
    const userId = userOf(ctx);
    const row = await lockEnvelope(ctx, input.envelopeId);
    assertCanActOnMeetingMinutesEnvelope(ctx, row, userId);
    if (row.status !== 'sent' && row.status !== 'in_progress') {
      throw new DomainError('SIGN_ENVELOPE_NOT_ACTIVE', 409, 'Reminders apply only to active envelopes');
    }
    if (row.expires_at !== null && new Date(row.expires_at).getTime() <= ctx.now.getTime()) {
      throw new DomainError('SIGN_ENVELOPE_EXPIRED', 409, 'Envelope has expired');
    }
    const customSubject = normalizeSignReminderText(input.subject, SIGN_REMIND_SUBJECT_MAX, 'Reminder subject');
    const customMessage = normalizeSignReminderText(input.message, SIGN_REMIND_MESSAGE_MAX, 'Reminder message');

    let query = ctx.trx
      .selectFrom('ludy_sign.signer')
      .select(['id', 'status', 'signer_role', 'role_label', 'email', 'delivery_mode', 'token_last_reminded_at'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', row.id)
      .forUpdate();
    if (input.signerId !== undefined) query = query.where('id', '=', input.signerId);
    const candidates = await query.execute();

    if (input.signerId !== undefined && candidates.length === 0) {
      throw new DomainError('SIGN_SIGNER_NOT_FOUND', 404, 'Signer not found on envelope');
    }
    const due = candidates.filter((s) => s.signer_role !== 'cc' && (s.status === 'pending' || s.status === 'viewed'));
    if (due.length === 0) {
      throw new DomainError('SIGN_NO_PENDING_SIGNERS', 409, 'No pending or viewed signers are eligible for a reminder');
    }

    const nowMs = ctx.now.getTime();
    const eligible = due.filter((s) => {
      if (s.token_last_reminded_at === null) return true;
      return nowMs - new Date(s.token_last_reminded_at).getTime() >= REMIND_COOLDOWN_MS;
    });
    if (eligible.length === 0) {
      throw new DomainError('SIGN_REMIND_RATE_LIMITED', 429, 'Signers were reminded recently; wait 5 minutes between reminders');
    }

    const remindedSignerIds = eligible.map((s) => s.id);
    await ctx.trx
      .updateTable('ludy_sign.signer')
      .set({ token_last_reminded_at: ctx.now, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', row.id)
      .where('id', 'in', remindedSignerIds)
      .execute();

    const effectiveReminderNote = customMessage ?? row.reminder_custom_note ?? null;
    let remindOrgName: string | null = null;
    for (const s of eligible) {
      if (s.delivery_mode === 'email' && s.email) {
        if (remindOrgName === null) {
          const tenant = await ctx.trx
            .selectFrom('ludy_kernel.tenant')
            .select('name')
            .where('org_id', '=', ctx.orgId)
            .executeTakeFirstOrThrow();
          remindOrgName = tenant.name;
        }
        await queueSignInviteEmail(ctx, {
          source: SIGN_REMIND_MAIL_SOURCE,
          templateKey: SIGN_REMIND_MAIL_TEMPLATE,
          orgName: remindOrgName,
          envelopeId: row.id,
          signerId: s.id,
          signerRole: s.signer_role === 'approver' ? 'approver' : 'signer',
          to: s.email,
          docTitle: row.title,
          roleLabel: s.role_label,
          expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : null,
          ...(customSubject ? { subject: customSubject } : {}),
          ...(effectiveReminderNote ? { reminderNote: effectiveReminderNote } : {}),
        });
      }
    }

    const hasCustomSubject = customSubject !== null;
    const hasCustomMessage = customMessage !== null;
    await appendSigningEvent(ctx.trx, {
      orgId: ctx.orgId,
      envelopeId: row.id,
      signerId: input.signerId ?? null,
      eventType: 'signer_reminded',
      actorType: 'user',
      actorId: userId,
      actorLabel: actorLabelOf(ctx),
      documentSha256: row.source_sha256,
      payloadJson: {
        signerIds: remindedSignerIds,
        ...(hasCustomSubject ? { hasCustomSubject } : {}),
        ...(hasCustomMessage ? { hasCustomMessage } : {}),
      },
      occurredAt: ctx.now,
    });
    ctx.audit({
      envelopeId: row.id,
      remindedCount: remindedSignerIds.length,
      signerIds: remindedSignerIds,
      hasCustomSubject,
      hasCustomMessage,
    });
    return { envelopeId: row.id, remindedSignerIds };
  },
});

const TERMINAL_STATUSES = new Set(['completed', 'declined', 'voided', 'expired']);

const envelopeVoid = defineCommand({
  name: 'sign.envelope.void',
  input: z.strictObject({
    envelopeId: zId,
    reason: z.string().trim().min(1).max(500).optional(),
  }),
  risk: 'R2',
  sideEffect: 'external',
  access: WRITERS,
  target,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope', [
      'status',
      'voided_at',
      'voided_by',
      'void_reason',
      'version',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'signer', ['status', 'updated_at']),
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope_approval_step', ['status', 'updated_at']),
    tableWrite(signManifest.tables, 'ludy_sign', 'signing_token', ['revoked_at', 'revoked_by']),
    SIGNING_OTP_INVALIDATE_WRITE,
    SIGNING_EVENT_WRITE,
  ],
  handler: async (ctx, input) => {
    const userId = userOf(ctx);
    const row = await lockEnvelope(ctx, input.envelopeId);
    if (row.created_by !== userId && ctx.role !== 'owner' && ctx.role !== 'admin') {
      throw new DomainError('SIGN_FORBIDDEN', 403, 'Only the envelope creator, owner, or admin can void this envelope');
    }
    if (TERMINAL_STATUSES.has(row.status)) {
      throw new DomainError('SIGN_ENVELOPE_TERMINAL', 409, `Envelope in status ${row.status} cannot be voided`);
    }

    const nextVersion = row.version + 1;
    await ctx.trx
      .updateTable('ludy_sign.envelope')
      .set({
        status: 'voided',
        voided_at: ctx.now,
        voided_by: userId,
        void_reason: input.reason ?? null,
        version: nextVersion,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    await ctx.trx
      .updateTable('ludy_sign.signer')
      .set({ status: 'voided', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', row.id)
      .where('status', 'in', ['waiting', 'pending', 'viewed'])
      .execute();

    await ctx.trx
      .updateTable('ludy_sign.envelope_approval_step')
      .set({ status: 'withdrawn', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', row.id)
      .where('status', 'in', ['waiting', 'pending'])
      .execute();

    const { rows: revokedRows } = await sql<{ count: number }>`
      SELECT ludy_sign.revoke_envelope_tokens(${row.id}::uuid) AS count
    `.execute(ctx.trx);
    const revokedTokens = Number(revokedRows[0]?.count ?? 0);

    await appendSigningEvent(ctx.trx, {
      orgId: ctx.orgId,
      envelopeId: row.id,
      eventType: 'envelope_voided',
      actorType: 'user',
      actorId: userId,
      actorLabel: actorLabelOf(ctx),
      documentSha256: row.source_sha256,
      payloadJson: { reasonProvided: Boolean(input.reason), revokedTokens },
      occurredAt: ctx.now,
    });
    ctx.audit({ envelopeId: row.id, status: 'voided', revokedTokens });
    return { envelopeId: row.id, status: 'voided' as const, revokedTokens, version: nextVersion };
  },
});

const envelopeAcknowledgeDecline = defineCommand({
  name: 'sign.envelope.acknowledge_decline',
  input: z.strictObject({
    envelopeId: zId,
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope', [
      'decline_acknowledged_at',
      'decline_acknowledged_by',
      'version',
      'updated_at',
    ]),
    SIGNING_EVENT_WRITE,
  ],
  handler: async (ctx, input) => {
    const userId = userOf(ctx);
    const row = await lockEnvelope(ctx, input.envelopeId);
    assertCanActOnMeetingMinutesEnvelope(ctx, row, userId);
    if (row.status !== 'declined') {
      throw new DomainError('SIGN_ENVELOPE_NOT_DECLINED', 409, 'Only declined envelopes can be acknowledged');
    }
    if (row.decline_acknowledged_at !== null) {
      const existingIso = new Date(row.decline_acknowledged_at).toISOString();
      ctx.audit({ envelopeId: row.id, alreadyAcknowledged: true, version: row.version });
      return {
        envelopeId: row.id,
        declineAcknowledgedAt: existingIso,
        version: row.version,
      };
    }
    const nextVersion = row.version + 1;
    await ctx.trx
      .updateTable('ludy_sign.envelope')
      .set({
        decline_acknowledged_at: ctx.now,
        decline_acknowledged_by: userId,
        version: nextVersion,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    await appendSigningEvent(ctx.trx, {
      orgId: ctx.orgId,
      envelopeId: row.id,
      eventType: 'envelope_decline_acknowledged',
      actorType: 'user',
      actorId: userId,
      actorLabel: actorLabelOf(ctx),
      documentSha256: row.source_sha256,
      payloadJson: { version: nextVersion },
      occurredAt: ctx.now,
    });
    ctx.audit({ envelopeId: row.id, version: nextVersion });
    return {
      envelopeId: row.id,
      declineAcknowledgedAt: ctx.now.toISOString(),
      version: nextVersion,
    };
  },
});

const zEnvelopeSealComplete = z.discriminatedUnion('outcome', [
  z.strictObject({
    envelopeId: zId,
    outcome: z.literal('sealed'),
    certificateCode: z.string().min(1).max(64),
    sealedFileId: zId,
    certificateFileId: zId,
  }),
  z.strictObject({
    envelopeId: zId,
    outcome: z.literal('failed'),
    error: z.string().min(1).max(500),
  }),
]);

export const envelopeSealComplete = defineCommand({
  name: 'sign.envelope.seal_complete',
  input: zEnvelopeSealComplete,
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  target,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope', [
      'sealed_file_id',
      'sealed_storage_key',
      'sealed_generation',
      'sealed_sha256',
      'certificate_file_id',
      'certificate_storage_key',
      'certificate_generation',
      'certificate_sha256',
      'certificate_code',
      'seal_status',
      'version',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope_obligation', [
      'org_id',
      'envelope_id',
      'contract_value',
      'currency',
      'obligations_json',
      'status',
      'created_at',
      'updated_at',
      'superseded_by_envelope_id',
      'superseded_at',
    ]),
    SIGNING_EVENT_WRITE,
    MAIL_MESSAGE_WRITE,
    WEBHOOK_DELIVERY_ENQUEUE_WRITE,
  ],
  handler: async (ctx, input) => {
    assertSystem(ctx);
    const row = await lockEnvelope(ctx, input.envelopeId);
    if (row.status !== 'completed') {
      throw new DomainError('SIGN_ENVELOPE_NOT_COMPLETED', 409, 'Only completed envelopes can be sealed');
    }
    if (row.source_kind === 'external_archived') {
      throw new DomainError(
        'SIGN_ENVELOPE_EXTERNAL_ARCHIVED',
        409,
        'Externally archived paper PDFs cannot be sealed by Ludy',
      );
    }
    if (row.seal_status === 'sealed') {
      ctx.audit({
        envelopeId: row.id,
        sealStatus: 'sealed',
        idempotent: true,
        ...(input.outcome === 'failed' ? { ignoredOutcome: input.outcome } : {}),
      });
      return {
        envelopeId: row.id,
        sealStatus: 'sealed' as const,
        sealedFileId: row.sealed_file_id,
        certificateFileId: row.certificate_file_id,
        certificateCode: row.certificate_code,
        idempotent: true,
        ...(input.outcome === 'failed' ? { ignoredOutcome: input.outcome } : {}),
      };
    }

    if (input.outcome === 'failed') {
      const nextVersion = row.version + 1;
      await ctx.trx
        .updateTable('ludy_sign.envelope')
        .set({ seal_status: 'failed', version: nextVersion, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.id)
        .execute();
      await appendSigningEvent(ctx.trx, {
        orgId: ctx.orgId,
        envelopeId: row.id,
        eventType: 'envelope_seal_failed',
        actorType: 'system',
        actorLabel: actorLabelOf(ctx),
        documentSha256: row.source_sha256,
        payloadJson: { error: input.error },
        occurredAt: ctx.now,
      });
      ctx.audit({ envelopeId: row.id, sealStatus: 'failed' });
      return {
        envelopeId: row.id,
        sealStatus: 'failed' as const,
        sealedFileId: null,
        certificateFileId: null,
        certificateCode: null,
      };
    }

    const [sealedFile, certFile] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.file')
        .select(['id', 'source', 'storage_key', 'generation', 'sha256'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.sealedFileId)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_kernel.file')
        .select(['id', 'source', 'storage_key', 'generation', 'sha256'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.certificateFileId)
        .executeTakeFirst(),
    ]);
    if (!sealedFile || sealedFile.source !== 'sign_sealed') {
      throw new DomainError('SIGN_INVALID_SEALED_FILE', 422, 'Sealed PDF file reference is invalid');
    }
    if (!certFile || certFile.source !== 'sign_certificate') {
      throw new DomainError('SIGN_INVALID_CERTIFICATE_FILE', 422, 'Certificate file reference is invalid');
    }

    const nextVersion = row.version + 1;
    await ctx.trx
      .updateTable('ludy_sign.envelope')
      .set({
        sealed_file_id: sealedFile.id,
        sealed_storage_key: sealedFile.storage_key,
        sealed_generation: sealedFile.generation,
        sealed_sha256: sealedFile.sha256,
        certificate_file_id: certFile.id,
        certificate_storage_key: certFile.storage_key,
        certificate_generation: certFile.generation,
        certificate_sha256: certFile.sha256,
        certificate_code: input.certificateCode,
        seal_status: 'sealed',
        version: nextVersion,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    if (
      row.parent_envelope_id !== null &&
      (row.relationship_kind === 'renewal' || row.relationship_kind === 'termination')
    ) {
      await ctx.trx
        .updateTable('ludy_sign.envelope_obligation')
        .set({
          superseded_by_envelope_id: row.id,
          superseded_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', row.parent_envelope_id)
        .where('superseded_by_envelope_id', 'is', null)
        .execute();
    }

    if (row.source_kind !== 'meeting_minutes') {
      const [depositHint, numericFields] = await Promise.all([
        row.source_kind === 'hr_contract'
          ? Promise.resolve(undefined)
          : ctx.trx
              .selectFrom('ludy_sign.envelope_deposit')
              .select(['formula_field_key'])
              .where('org_id', '=', ctx.orgId)
              .where('envelope_id', '=', row.id)
              .executeTakeFirst(),
        ctx.trx
          .selectFrom('ludy_sign.field')
          .select(['field_key', 'field_type', 'label', 'formula_json', 'value_text', 'filled_at'])
          .where('org_id', '=', ctx.orgId)
          .where('envelope_id', '=', row.id)
          .where('field_type', 'in', ['formula', 'number', 'pricing_table'])
          .orderBy('page_number', 'asc')
          .orderBy('created_at', 'asc')
          .orderBy('id', 'asc')
          .execute(),
      ]);

      const proposedValue = resolveSealedContractValueFromFields(
        numericFields.map((f) => {
          const isPricing = f.field_type === 'pricing_table';
          const pricingComputed = isPricing ? parseSignPricingTableComputed(f.value_text) : null;
          return {
            fieldKey: f.field_key ?? null,
            fieldType: isPricing ? 'formula' : f.field_type,
            label: f.label ?? null,
            formulaCurrency: isPricing ? 'VND' : (parseFieldFormula(f.formula_json)?.currency ?? null),
            valueText: isPricing ? (pricingComputed?.grandTotal ?? null) : (f.value_text ?? null),
            filledAt: f.filled_at ?? null,
          };
        }),
        depositHint?.formula_field_key ?? null,
      );

      if (proposedValue) {
        const existingObligation = await ctx.trx
          .selectFrom('ludy_sign.envelope_obligation')
          .select(['id', 'status', 'currency'])
          .where('org_id', '=', ctx.orgId)
          .where('envelope_id', '=', row.id)
          .forUpdate()
          .executeTakeFirst();

        if (!existingObligation) {
          await ctx.trx
            .insertInto('ludy_sign.envelope_obligation')
            .values({
              org_id: ctx.orgId,
              envelope_id: row.id,
              contract_value: proposedValue.contractValue,
              currency: proposedValue.currency,
              obligations_json: '[]',
              status: 'proposed',
              created_at: ctx.now,
              updated_at: ctx.now,
            })
            .execute();
        } else if (existingObligation.status !== 'confirmed') {
          await ctx.trx
            .updateTable('ludy_sign.envelope_obligation')
            .set({
              contract_value: proposedValue.contractValue,
              currency: proposedValue.currency,
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', existingObligation.id)
            .execute();
        }
      }
    }

    await appendSigningEvent(ctx.trx, {
      orgId: ctx.orgId,
      envelopeId: row.id,
      eventType: 'envelope_sealed',
      actorType: 'system',
      actorLabel: actorLabelOf(ctx),
      documentSha256: sealedFile.sha256,
      payloadJson: {
        certificateCode: input.certificateCode,
        sealedSha256: sealedFile.sha256,
        certificateSha256: certFile.sha256,
      },
      occurredAt: ctx.now,
    });

    const recipientRows = await ctx.trx
      .selectFrom('ludy_sign.signer')
      .select(['signer_role', 'email', 'delivery_mode'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', row.id)
      .execute();
    const isDirectLinkEnvelope = await isDirectLinkEnvelopeInTrx(ctx.trx, ctx.orgId, row.id, row.direct_link_id);
    const eligibleRecipients = isDirectLinkEnvelope
      ? recipientRows.filter((r) => r.delivery_mode === 'email')
      : recipientRows;
    const { rows: senderProfiles } = await sql<{ email: string | null }>`
      SELECT email FROM ludy_kernel.member_emails(${[row.created_by]}::uuid[])`.execute(ctx.trx);
    const signerCount = Math.max(1, recipientRows.filter((r) => r.signer_role !== 'cc').length);
    const seenEmails = new Set<string>();
    const emailRecipients = [
      ...senderProfiles.map((p) => p.email),
      ...eligibleRecipients.map((r) => r.email),
    ]
      .map((rawEmail) => rawEmail?.trim().toLowerCase() ?? '')
      .filter((addr) => {
        if (!addr || seenEmails.has(addr)) return false;
        seenEmails.add(addr);
        return true;
      });
    if (emailRecipients.length > 0) {
      const tenant = await ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select('name')
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirstOrThrow();
      const completedAtIso = row.completed_at ? new Date(row.completed_at).toISOString() : ctx.now.toISOString();
      for (const addr of emailRecipients) {
        await queueSignCompletedEmail(ctx, {
          orgName: tenant.name,
          envelopeId: row.id,
          to: addr,
          docTitle: row.title,
          certificateCode: input.certificateCode,
          sealedSha256: sealedFile.sha256,
          completedAtIso,
          signerCount,
        });
      }
    }
    await ctx.emit('sign.envelope.completed', {
      envelopeId: row.id,
      sourceKind: row.source_kind,
      sourceId: row.source_id,
      sealedFileId: sealedFile.id,
      sealedSha256: sealedFile.sha256,
      certificateCode: input.certificateCode,
    });
    await enqueueSignWebhookEvent(ctx, {
      envelopeId: row.id,
      eventType: 'sign.envelope.completed',
      status: 'completed',
      occurredAt: ctx.now,
      completedAt: row.completed_at ? new Date(row.completed_at) : ctx.now,
      certificateCode: input.certificateCode,
      sealedSha256: sealedFile.sha256,
    });
    ctx.audit({
      envelopeId: row.id,
      sealStatus: 'sealed',
      sealedFileId: sealedFile.id,
      certificateFileId: certFile.id,
    });
    return {
      envelopeId: row.id,
      sealStatus: 'sealed' as const,
      sealedFileId: sealedFile.id,
      certificateFileId: certFile.id,
      certificateCode: input.certificateCode,
    };
  },
});

const envelopeExpireSweep = defineCommand({
  name: 'sign.envelope.expire_sweep',
  runsWhenOff: 'expires overdue signing envelopes and revokes active tokens while the app is off',
  input: z.strictObject({}),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope', ['status', 'expired_at', 'version', 'updated_at']),
    tableWrite(signManifest.tables, 'ludy_sign', 'signer', ['status', 'updated_at']),
    tableWrite(signManifest.tables, 'ludy_sign', 'signing_token', ['revoked_at', 'revoked_by']),
    SIGNING_OTP_INVALIDATE_WRITE,
    SIGNING_EVENT_WRITE,
    WEBHOOK_DELIVERY_ENQUEUE_WRITE,
  ],
  handler: async (ctx) => {
    assertSystem(ctx);
    const due = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select(['id', 'source_sha256', 'version'])
      .where('org_id', '=', ctx.orgId)
      .where('status', 'in', ['sent', 'in_progress'])
      .where('expires_at', 'is not', null)
      .where('expires_at', '<=', ctx.now)
      .orderBy('expires_at', 'asc')
      .orderBy('id', 'asc')
      .limit(EXPIRE_SWEEP_BATCH)
      .forUpdate()
      .skipLocked()
      .execute();

    for (const env of due) {
      await expireEnvelopeInTrx(ctx, {
        envelopeId: env.id,
        nextVersion: env.version + 1,
        sourceSha256: env.source_sha256,
        actorLabel: actorLabelOf(ctx),
      });
    }

    ctx.audit({ expiredCount: due.length });
    return { expiredCount: due.length, expiredIds: due.map((e) => e.id) };
  },
});

const orgCleanup = defineCommand({
  name: 'sign.org.cleanup',
  runsWhenOff: 'prunes expired sign tokens and OTPs under retention while the app is off',
  input: z.strictObject({
    tokenRetentionDays: z.number().int().min(1).max(3650).default(DEFAULT_RETENTION_DAYS),
    otpRetentionHours: z.number().int().min(1).max(8760).default(DEFAULT_OTP_RETENTION_HOURS),
  }),
  risk: 'R3',
  sideEffect: 'irreversible',
  access: 'system',
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'signing_otp', ['id']),
    tableWrite(signManifest.tables, 'ludy_sign', 'signing_token', ['id']),
    tableWrite(signManifest.tables, 'ludy_sign', 'template_direct_link', ['id']),
    // Pruning a revoked template_direct_link clears envelope.direct_link_id via ON DELETE SET NULL.
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope', ['direct_link_id']),
  ],
  handler: async (ctx, input) => {
    assertSystem(ctx);
    const otpCutoff = new Date(ctx.now.getTime() - input.otpRetentionHours * 3_600_000);
    const tokenCutoff = new Date(ctx.now.getTime() - input.tokenRetentionDays * 86_400_000);
    const { rows } = await sql<{
      counts: { otps: number; tokens: number; directLinks?: number; drafts: number; draftEvents: number };
    }>`
      SELECT ludy_sign.cleanup_org_secrets(${otpCutoff}::timestamptz, ${tokenCutoff}::timestamptz) AS counts
    `.execute(ctx.trx);
    const counts = rows[0]?.counts ?? { otps: 0, tokens: 0, drafts: 0, draftEvents: 0 };
    ctx.audit({
      otps: counts.otps,
      tokens: counts.tokens,
      directLinks: counts.directLinks ?? 0,
      drafts: counts.drafts,
      draftEvents: counts.draftEvents,
      otpCutoff: otpCutoff.toISOString(),
      tokenCutoff: tokenCutoff.toISOString(),
    });
    return counts;
  },
});

const envelopeSharedSummarySet = defineCommand({
  name: 'sign.envelope.shared_summary_set',
  input: z.strictObject({
    envelopeId: zId,
    shareSummaryWithSigners: z.boolean(),
    sharedSummary: zSignSharedSummary.nullable(),
    expectedVersion: z.number().int().positive().optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope', [
      'share_summary_with_signers',
      'shared_summary_json',
      'version',
      'updated_at',
    ]),
    SIGNING_EVENT_WRITE,
  ],
  handler: async (ctx, input) => {
    const userId = userOf(ctx);
    const row = await lockEnvelope(ctx, input.envelopeId);
    if (ctx.role !== 'owner' && ctx.role !== 'admin' && row.created_by !== userId) {
      throw new DomainError(
        'SIGN_FORBIDDEN',
        403,
        'Only the envelope creator, organization owner, or admin can update the counterparty summary',
      );
    }
    if (row.status !== 'draft' && row.status !== 'sent' && row.status !== 'in_progress') {
      throw new DomainError('SIGN_ENVELOPE_TERMINAL', 409, 'Counterparty summary cannot be modified on a closed envelope');
    }
    if (row.status === 'draft') {
      assertEnvelopeDraftUnlocked(row);
    }
    if (input.expectedVersion !== undefined && row.version !== input.expectedVersion) {
      throw new DomainError('SIGN_VERSION_CONFLICT', 409, 'Envelope version conflict');
    }

    const primary = await resolvePrimaryEnvelopeDocMeta(ctx.trx, ctx.orgId, row);
    const cleanSummary = sanitizeSharedSummaryForWrite(input.sharedSummary, primary.pageCount);
    if (input.shareSummaryWithSigners && cleanSummary === null) {
      throw new DomainError('VALIDATION', 422, 'sharedSummary is required when shareSummaryWithSigners is true');
    }

    const nextVersion = row.version + 1;
    await ctx.trx
      .updateTable('ludy_sign.envelope')
      .set({
        share_summary_with_signers: input.shareSummaryWithSigners,
        shared_summary_json: cleanSummary ? JSON.stringify(cleanSummary) : null,
        version: nextVersion,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    await appendSigningEvent(ctx.trx, {
      orgId: ctx.orgId,
      envelopeId: row.id,
      eventType: 'envelope_shared_summary_updated',
      actorType: 'user',
      actorId: userId,
      actorLabel: actorLabelOf(ctx),
      documentSha256: row.source_sha256,
      payloadJson: {
        shareSummaryWithSigners: input.shareSummaryWithSigners,
        keyTermCount: cleanSummary?.keyTerms.length ?? 0,
      },
      occurredAt: ctx.now,
    });

    ctx.audit({
      envelopeId: row.id,
      shareSummaryWithSigners: input.shareSummaryWithSigners,
      keyTermCount: cleanSummary?.keyTerms.length ?? 0,
      version: nextVersion,
    });

    return {
      envelopeId: row.id,
      shareSummaryWithSigners: input.shareSummaryWithSigners,
      sharedSummary: cleanSummary,
      version: nextVersion,
    };
  },
});

const DUPLICATE_TITLE_SUFFIX = ' (Bản sao)';

function buildDuplicateEnvelopeTitle(originalTitle: string, overrideTitle?: string): string {
  if (overrideTitle !== undefined) return overrideTitle;
  const base = originalTitle.trim() || 'Tài liệu';
  const maxBaseLen = 300 - DUPLICATE_TITLE_SUFFIX.length;
  return `${base.slice(0, maxBaseLen)}${DUPLICATE_TITLE_SUFFIX}`;
}

const envelopeDuplicate = defineCommand({
  name: 'sign.envelope.duplicate',
  input: zSignEnvelopeDuplicateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope', [
      'org_id',
      'title',
      'subject',
      'message',
      'status',
      'routing_mode',
      'allow_delegation',
      'source_kind',
      'source_id',
      'source_file_id',
      'source_storage_key',
      'source_generation',
      'source_sha256',
      'inspect_status',
      'auto_remind_before_expiry',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope_document', [
      'org_id',
      'envelope_id',
      'doc_index',
      'title',
      'file_id',
      'storage_key',
      'generation',
      'source_sha256',
      'inspect_status',
      'packet_role',
      'created_at',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'signer', [
      'org_id',
      'envelope_id',
      'role_key',
      'routing_order',
      'signer_role',
      'role_label',
      'name',
      'email',
      'phone',
      'delivery_mode',
      'require_email_otp',
      'user_id',
      'status',
      'created_at',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'field', [
      'org_id',
      'envelope_id',
      'document_id',
      'signer_id',
      'field_type',
      'page_number',
      'x_norm',
      'y_norm',
      'w_norm',
      'h_norm',
      'label',
      'required',
      'proposed_by_ai',
      'font_size_pt',
      'options_json',
      'field_key',
      'condition_json',
      'formula_json',
      'validation_json',
      'created_at',
      'updated_at',
    ]),
    SIGNING_EVENT_WRITE,
  ],
  handler: async (ctx, input): Promise<SignEnvelopeDuplicateResult> => {
    const userId = userOf(ctx);
    await assertEsignQuotaForCreate(ctx, getContextEsignQuota(ctx));
    const source = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .executeTakeFirst();

    if (!source) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    }
    assertCanAccessEnvelopeRow(ctx, source, 'Envelope not found');

    if (source.source_kind === 'hr_contract' || source.source_kind === 'meeting_minutes') {
      throw new DomainError(
        'SIGN_DUPLICATE_UNSUPPORTED',
        422,
        'HR contract and meeting minutes envelopes cannot be duplicated',
      );
    }
    // The copy is standalone: it no longer names the quote, so its discount is checked here (#11936).
    if (source.source_kind === 'crm_quote' && source.source_id) await assertQuoteDiscountApproved(ctx, source.source_id, userId);

    const sourceDocs = await ctx.trx
      .selectFrom('ludy_sign.envelope_document')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', source.id)
      .orderBy('doc_index', 'asc')
      .orderBy('id', 'asc')
      .execute();

    let primaryFile: { id: string; storage_key: string; generation: string; sha256: string };
    if (sourceDocs.length > 0) {
      primaryFile = {
        id: sourceDocs[0]!.file_id,
        storage_key: sourceDocs[0]!.storage_key,
        generation: sourceDocs[0]!.generation,
        sha256: sourceDocs[0]!.source_sha256,
      };
    } else if (source.source_file_id && source.source_storage_key && source.source_generation) {
      primaryFile = {
        id: source.source_file_id,
        storage_key: source.source_storage_key,
        generation: source.source_generation,
        sha256: source.source_sha256,
      };
    } else {
      throw new DomainError('SIGN_INVALID_SOURCE', 422, 'Source envelope has no document to duplicate');
    }

    await assertSignSourceFileConfidentiality(ctx, {
      fileId: primaryFile.id,
      storageKey: primaryFile.storage_key,
      sourceKind: 'standalone',
      sourceId: null,
      envelopeCreatedAt: ctx.now,
      allowTemplate: true,
    });
    for (const extraDoc of sourceDocs.slice(1)) {
      await assertSignSourceFileConfidentiality(ctx, {
        fileId: extraDoc.file_id,
        storageKey: extraDoc.storage_key,
        sourceKind: 'standalone',
        sourceId: null,
        envelopeCreatedAt: ctx.now,
        allowTemplate: true,
      });
    }

    const packetFileIds = [primaryFile.id, ...sourceDocs.slice(1).map((d) => d.file_id)];
    const uniquePacketFileIds = [...new Set(packetFileIds)];
    const packetFileRows = await ctx.trx
      .selectFrom('ludy_kernel.file')
      .select(['id', 'size_bytes'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', uniquePacketFileIds)
      .execute();
    const sizeByFileId = new Map(packetFileRows.map((row) => [row.id, Number(row.size_bytes)]));
    let totalPacketBytes = 0;
    for (const fileId of packetFileIds) {
      const sizeBytes = sizeByFileId.get(fileId);
      if (sizeBytes === undefined || !Number.isFinite(sizeBytes)) {
        throw new DomainError('SIGN_FILE_NOT_FOUND', 404, 'Packet source file not found');
      }
      totalPacketBytes += sizeBytes;
    }
    if (totalPacketBytes > EXTRACT_LIMITS.maxFileBytes) {
      throw new DomainError(
        'SIGN_PACKET_SIZE_LIMIT',
        422,
        'Total PDF size across packet documents exceeds 25 MiB limit',
      );
    }

    const copyTitle = buildDuplicateEnvelopeTitle(source.title, input.title);

    const duplicated = await ctx.trx
      .insertInto('ludy_sign.envelope')
      .values({
        org_id: ctx.orgId,
        title: copyTitle,
        subject: source.subject,
        message: source.message,
        status: 'draft',
        routing_mode: source.routing_mode,
        allow_delegation: source.allow_delegation,
        source_kind: 'standalone',
        source_id: null,
        source_file_id: primaryFile.id,
        source_storage_key: primaryFile.storage_key,
        source_generation: primaryFile.generation,
        source_sha256: primaryFile.sha256,
        inspect_status: 'pending',
        auto_remind_before_expiry: source.auto_remind_before_expiry,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id', 'status', 'inspect_status', 'version'])
      .executeTakeFirstOrThrow();

    const docSpecs =
      sourceDocs.length > 0
        ? sourceDocs.map((d) => ({
            oldId: d.id,
            docIndex: d.doc_index,
            title: sourceDocs.length === 1 ? copyTitle : d.title,
            fileId: d.file_id,
            storageKey: d.storage_key,
            generation: d.generation,
            sourceSha256: d.source_sha256,
            packetRole: d.packet_role,
          }))
        : [
            {
              oldId: null as string | null,
              docIndex: 1,
              title: copyTitle,
              fileId: primaryFile.id,
              storageKey: primaryFile.storage_key,
              generation: primaryFile.generation,
              sourceSha256: primaryFile.sha256,
              packetRole: 'contract' as const,
            },
          ];

    const insertedDocs = await ctx.trx
      .insertInto('ludy_sign.envelope_document')
      .values(
        docSpecs.map((d) => ({
          org_id: ctx.orgId,
          envelope_id: duplicated.id,
          doc_index: d.docIndex,
          title: d.title,
          file_id: d.fileId,
          storage_key: d.storageKey,
          generation: d.generation,
          source_sha256: d.sourceSha256,
          packet_role: d.packetRole,
          inspect_status: 'pending' as const,
          created_at: ctx.now,
          updated_at: ctx.now,
        })),
      )
      .returning(['id', 'doc_index'])
      .execute();

    const oldDocIdToNew = new Map<string, string>();
    docSpecs.forEach((spec, idx) => {
      const inserted = insertedDocs[idx];
      if (spec.oldId && inserted) {
        oldDocIdToNew.set(spec.oldId, inserted.id);
      }
    });
    const doc1NewId = insertedDocs[0]?.id ?? null;

    const sourceSigners = await ctx.trx
      .selectFrom('ludy_sign.signer')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', source.id)
      .orderBy('routing_order', 'asc')
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute();

    if (sourceSigners.length > EXTRACT_LIMITS.maxPdfSealSigners) {
      throw new DomainError(
        'SIGN_SIGNER_LIMIT',
        409,
        `An envelope can have at most ${EXTRACT_LIMITS.maxPdfSealSigners} signers`,
      );
    }

    const oldSignerIdToNew = new Map<string, string>();
    if (sourceSigners.length > 0) {
      let insertedSigners: Array<{ id: string }>;
      try {
        insertedSigners = await ctx.trx
          .insertInto('ludy_sign.signer')
          .values(
            sourceSigners.map((s) => ({
              org_id: ctx.orgId,
              envelope_id: duplicated.id,
              role_key: s.role_key,
              routing_order: s.routing_order,
              signer_role: s.signer_role,
              role_label: s.role_label,
              name: s.name,
              email: s.email,
              phone: s.phone,
              delivery_mode: s.delivery_mode,
              require_email_otp: s.require_email_otp,
              user_id: s.signer_role === 'cc' ? null : (s.user_id ?? null),
              status: 'waiting' as const,
              created_at: ctx.now,
              updated_at: ctx.now,
            })),
          )
          .returning(['id'])
          .execute();
      } catch (err) {
        rethrowSignInvalidSigner(err);
      }

      sourceSigners.forEach((s, idx) => {
        const inserted = insertedSigners[idx];
        if (inserted) {
          oldSignerIdToNew.set(s.id, inserted.id);
        }
      });
    }

    const sourceFields = await ctx.trx
      .selectFrom('ludy_sign.field')
      .select([
        'id',
        'document_id',
        'signer_id',
        'field_type',
        'page_number',
        'x_norm',
        'y_norm',
        'w_norm',
        'h_norm',
        'label',
        'required',
        'proposed_by_ai',
        'font_size_pt',
        'options_json',
        'field_key',
        'condition_json',
        'formula_json',
        'validation_json',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', source.id)
      .orderBy('page_number', 'asc')
      .orderBy('y_norm', 'asc')
      .orderBy('x_norm', 'asc')
      .orderBy('id', 'asc')
      .execute();

    const fieldInsertValues = sourceFields.flatMap((f) => {
      const newSignerId = oldSignerIdToNew.get(f.signer_id);
      if (!newSignerId) return [];
      const mappedDocId = (f.document_id ? oldDocIdToNew.get(f.document_id) : undefined) ?? doc1NewId;
      return [
        {
          org_id: ctx.orgId,
          envelope_id: duplicated.id,
          document_id: mappedDocId,
          signer_id: newSignerId,
          field_type: f.field_type,
          page_number: f.page_number,
          x_norm: String(f.x_norm),
          y_norm: String(f.y_norm),
          w_norm: String(f.w_norm),
          h_norm: String(f.h_norm),
          label: f.label,
          required: f.required,
          proposed_by_ai: f.proposed_by_ai,
          font_size_pt: f.font_size_pt,
          options_json: serializeFieldOptionsForType(f.field_type, parseFieldOptions(f.options_json)),
          field_key: f.field_key,
          condition_json: serializeFieldCondition(f.field_type, parseFieldCondition(f.condition_json)),
          formula_json: serializeFieldFormula(f.field_type, parseFieldFormula(f.formula_json)),
          validation_json: serializeFieldValidation(f.field_type, parseFieldValidation(f.validation_json)),
          created_at: ctx.now,
          updated_at: ctx.now,
        },
      ];
    });

    if (fieldInsertValues.length > 0) {
      await ctx.trx.insertInto('ludy_sign.field').values(fieldInsertValues).execute();
    }

    await appendSigningEvent(ctx.trx, {
      orgId: ctx.orgId,
      envelopeId: duplicated.id,
      eventType: 'envelope_created',
      actorType: 'user',
      actorId: userId,
      actorLabel: actorLabelOf(ctx),
      documentSha256: primaryFile.sha256,
      payloadJson: {
        duplicatedFromEnvelopeId: source.id,
        title: copyTitle,
        signerCount: sourceSigners.length,
        fieldCount: fieldInsertValues.length,
      },
      occurredAt: ctx.now,
    });

    for (const doc of insertedDocs) {
      await ctx.emit('sign.envelope.document_inspect_queued', {
        envelopeId: duplicated.id,
        documentId: doc.id,
      });
    }

    ctx.audit({
      envelopeId: duplicated.id,
      duplicatedFromEnvelopeId: source.id,
      signerCount: sourceSigners.length,
      fieldCount: fieldInsertValues.length,
    });

    return {
      envelopeId: duplicated.id,
      title: copyTitle,
      status: duplicated.status,
      inspectStatus: duplicated.inspect_status,
      version: duplicated.version,
    };
  },
});


const zEnvelopePrepPages = z
  .strictObject({
    envelopeId: zId,
    documentId: zId.nullable().optional(),
    expectedVersion: z.number().int().min(1).optional(),
    newFileId: zId,
    newSha256: z.string().regex(SIGN_SHA256_HEX_PATTERN),
    pages: z
      .array(
        z.strictObject({
          sourcePage: z.number().int().min(1).max(EXTRACT_LIMITS.maxPdfSignPages),
          rotateDeg: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]),
        }),
      )
      .min(1)
      .max(EXTRACT_LIMITS.maxPdfSignPages),
    pageCount: z.number().int().min(1).max(EXTRACT_LIMITS.maxPdfSignPages),
    pageDimensions: z.array(zPageDimension).min(1).max(EXTRACT_LIMITS.maxPdfSignPages),
    detectedTags: zSignInspectDetectedTags.optional().default([]),
    pageTexts: z.array(zInspectPageText).min(1).max(EXTRACT_LIMITS.maxPdfSignPages).optional(),
    confirmDropAffectedFields: z.boolean().default(false),
    actedByUserId: zId,
    actedByLabel: z.string().min(1).max(200).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.pageCount !== value.pages.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['pageCount'],
        message: 'pageCount must equal pages length',
      });
    }
    if (value.pageDimensions.length !== value.pageCount) {
      ctx.addIssue({
        code: 'custom',
        path: ['pageDimensions'],
        message: 'pageDimensions length must equal pageCount',
      });
    }
    const seen = new Set<number>();
    for (let i = 0; i < value.pages.length; i += 1) {
      const pageOp = value.pages[i];
      if (!pageOp) continue;
      if (seen.has(pageOp.sourcePage)) {
        ctx.addIssue({
          code: 'custom',
          path: ['pages', i, 'sourcePage'],
          message: `Duplicate sourcePage ${pageOp.sourcePage} is not allowed`,
        });
      }
      seen.add(pageOp.sourcePage);
    }
  });

const envelopePrepPages = defineCommand({
  name: 'sign.envelope.prep_pages',
  input: zEnvelopePrepPages,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope', [
      'source_file_id',
      'source_storage_key',
      'source_generation',
      'source_sha256',
      'inspect_status',
      'inspect_error',
      'page_count',
      'page_dimensions_json',
      'detected_tags_json',
      'version',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope_document', [
      'file_id',
      'storage_key',
      'generation',
      'source_sha256',
      'inspect_status',
      'inspect_error',
      'page_count',
      'page_dimensions_json',
      'detected_tags_json',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'field', ['page_number', 'updated_at']),
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope_page_text', ENVELOPE_PAGE_TEXT_WRITE_COLS),
    SIGNING_EVENT_WRITE,
  ],
  handler: async (ctx, input) => {
    assertSystem(ctx);
    const row = await lockEnvelope(ctx, input.envelopeId);
    assertEditableDraft(row);
    if (input.expectedVersion !== undefined && row.version !== input.expectedVersion) {
      throw new DomainError('SIGN_VERSION_CONFLICT', 409, 'Envelope was modified concurrently', {
        version: row.version,
      });
    }

    const fileRow = await ctx.trx
      .selectFrom('ludy_kernel.file')
      .select(['id', 'storage_key', 'generation', 'sha256', 'content_type', 'source'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.newFileId)
      .executeTakeFirst();
    if (
      !fileRow ||
      !fileRow.storage_key ||
      !fileRow.generation ||
      !fileRow.sha256 ||
      fileRow.source !== 'sign_document' ||
      fileRow.content_type !== 'application/pdf' ||
      fileRow.sha256 !== input.newSha256
    ) {
      throw new DomainError(
        'SIGN_INVALID_SOURCE_FILE',
        422,
        'Transformed PDF file must be an ingested application/pdf with source sign_document',
      );
    }
    const newStorageKey = fileRow.storage_key;
    const newGeneration = fileRow.generation;
    const newFileSha256 = fileRow.sha256;

    let targetDoc: {
      id: string;
      doc_index: number;
      inspect_status: string;
      page_count: number | null;
    } | null = null;
    if (input.documentId) {
      const found = await ctx.trx
        .selectFrom('ludy_sign.envelope_document')
        .select(['id', 'doc_index', 'inspect_status', 'page_count'])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', row.id)
        .where('id', '=', input.documentId)
        .forUpdate()
        .executeTakeFirst();
      if (!found) {
        throw new DomainError('SIGN_DOCUMENT_NOT_FOUND', 404, 'Packet document not found');
      }
      targetDoc = found;
    } else {
      const firstDoc = await ctx.trx
        .selectFrom('ludy_sign.envelope_document')
        .select(['id', 'doc_index', 'inspect_status', 'page_count'])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', row.id)
        .orderBy('doc_index', 'asc')
        .orderBy('id', 'asc')
        .forUpdate()
        .executeTakeFirst();
      targetDoc = firstDoc ?? null;
    }

    const prevPageCount = targetDoc ? targetDoc.page_count : row.page_count;
    if (prevPageCount !== null) {
      for (const op of input.pages) {
        if (op.sourcePage > prevPageCount) {
          throw new DomainError(
            'SIGN_INVALID_PAGE_PREP',
            422,
            `Requested sourcePage ${op.sourcePage} exceeds document page count ${prevPageCount}`,
          );
        }
      }
    }

    let fieldsQuery = ctx.trx
      .selectFrom('ludy_sign.field')
      .select(['id', 'page_number'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', row.id);
    if (targetDoc) {
      if (targetDoc.doc_index === 1) {
        const docId = targetDoc.id;
        fieldsQuery = fieldsQuery.where((eb) =>
          eb.or([eb('document_id', '=', docId), eb('document_id', 'is', null)]),
        );
      } else {
        fieldsQuery = fieldsQuery.where('document_id', '=', targetDoc.id);
      }
    } else {
      fieldsQuery = fieldsQuery.where('document_id', 'is', null);
    }
    const existingFields = await fieldsQuery.forUpdate().execute();

    const opBySourcePage = new Map<number, { newPage: number; rotateDeg: 0 | 90 | 180 | 270 }>();
    for (let i = 0; i < input.pages.length; i += 1) {
      const op = input.pages[i];
      if (!op) continue;
      opBySourcePage.set(op.sourcePage, { newPage: i + 1, rotateDeg: op.rotateDeg });
    }

    const dropFieldIds: string[] = [];
    const affectedPagesSet = new Set<number>();
    const remapFields: Array<{ id: string; nextPage: number }> = [];

    for (const field of existingFields) {
      const mapped = opBySourcePage.get(field.page_number);
      if (!mapped || mapped.rotateDeg !== 0) {
        dropFieldIds.push(field.id);
        affectedPagesSet.add(field.page_number);
      } else if (mapped.newPage !== field.page_number) {
        remapFields.push({ id: field.id, nextPage: mapped.newPage });
      }
    }

    if (dropFieldIds.length > 0 && !input.confirmDropAffectedFields) {
      const affectedPages = [...affectedPagesSet].sort((a, b) => a - b);
      throw new DomainError(
        'SIGN_PREP_AFFECTS_FIELDS',
        409,
        'Some placed fields sit on deleted or rotated pages and require confirmation to drop',
        { affectedFieldCount: dropFieldIds.length, affectedPages },
      );
    }

    if (dropFieldIds.length > 0) {
      await ctx.trx
        .deleteFrom('ludy_sign.field')
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', row.id)
        .where('id', 'in', dropFieldIds)
        .execute();
    }

    for (const item of remapFields) {
      await ctx.trx
        .updateTable('ludy_sign.field')
        .set({ page_number: item.nextPage, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', row.id)
        .where('id', '=', item.id)
        .execute();
    }

    const dimsJson = JSON.stringify(input.pageDimensions);
    const tagsJson = JSON.stringify(input.detectedTags);

    if (targetDoc) {
      await ctx.trx
        .updateTable('ludy_sign.envelope_document')
        .set({
          file_id: fileRow.id,
          storage_key: newStorageKey,
          generation: newGeneration,
          source_sha256: newFileSha256,
          inspect_status: 'passed',
          inspect_error: null,
          page_count: input.pageCount,
          page_dimensions_json: dimsJson,
          detected_tags_json: tagsJson,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', targetDoc.id)
        .execute();
    }

    if (input.pageTexts && input.pageTexts.length > 0) {
      await upsertEnvelopeDocumentPageTexts(ctx.trx, {
        orgId: ctx.orgId,
        envelopeId: row.id,
        documentId: targetDoc?.id ?? null,
        docIndex: targetDoc?.doc_index ?? 1,
        sourceSha256: newFileSha256,
        pages: input.pageTexts,
        now: ctx.now,
      });
    } else {
      await ctx.trx
        .deleteFrom('ludy_sign.envelope_page_text')
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', row.id)
        .where('doc_index', '=', targetDoc?.doc_index ?? 1)
        .execute();
    }

    const synced = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select(['version'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .executeTakeFirstOrThrow();
    const nextVersion = synced.version + 1;

    if (!targetDoc) {
      await ctx.trx
        .updateTable('ludy_sign.envelope')
        .set({
          source_file_id: fileRow.id,
          source_storage_key: newStorageKey,
          source_generation: newGeneration,
          source_sha256: newFileSha256,
          inspect_status: 'passed',
          inspect_error: null,
          page_count: input.pageCount,
          page_dimensions_json: dimsJson,
          detected_tags_json: tagsJson,
          version: nextVersion,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.id)
        .execute();
    } else if (targetDoc.doc_index === 1) {
      // Note: ludy_sign.envelope_document_sync() AFTER UPDATE trigger already synced envelope.inspect_status,
      // aggregate page_count, page_dimensions_json, and detected_tags_json across all packet documents.
      await ctx.trx
        .updateTable('ludy_sign.envelope')
        .set({
          source_file_id: fileRow.id,
          source_storage_key: newStorageKey,
          source_generation: newGeneration,
          source_sha256: newFileSha256,
          version: nextVersion,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.id)
        .execute();
    } else {
      await ctx.trx
        .updateTable('ludy_sign.envelope')
        .set({
          version: nextVersion,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.id)
        .execute();
    }

    await appendSigningEvent(ctx.trx, {
      orgId: ctx.orgId,
      envelopeId: row.id,
      eventType: 'envelope_updated',
      actorType: 'user',
      actorId: input.actedByUserId,
      actorLabel: input.actedByLabel ?? `user:${input.actedByUserId}`,
      documentSha256: newFileSha256,
      payloadJson: {
        action: 'prep_pages',
        documentId: targetDoc?.id ?? null,
        docIndex: targetDoc?.doc_index ?? 1,
        pageCount: input.pageCount,
        droppedFieldCount: dropFieldIds.length,
        remappedFieldCount: remapFields.length,
      },
      occurredAt: ctx.now,
    });

    ctx.audit({
      envelopeId: row.id,
      documentId: targetDoc?.id ?? null,
      fileId: fileRow.id,
      pageCount: input.pageCount,
      droppedFieldCount: dropFieldIds.length,
      remappedFieldCount: remapFields.length,
      version: nextVersion,
    });

    return {
      envelopeId: row.id,
      documentId: targetDoc?.id ?? null,
      fileId: fileRow.id,
      sha256: fileRow.sha256,
      pageCount: input.pageCount,
      version: nextVersion,
      droppedFieldCount: dropFieldIds.length,
      remappedFieldCount: remapFields.length,
    };
  },
});

const envelopePrepPagesRequest = defineCommand({
  name: 'sign.envelope.prep_pages_request',
  input: zEnvelopePrepPages,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target,
  writes: [],
  handler: async (ctx, input) => {
    const userId = userOf(ctx);
    const row = await lockEnvelope(ctx, input.envelopeId);
    assertCanAccessEnvelopeRow(ctx, row);
    await assertCanAccessMeetingMinutesEnvelopeRow(ctx, row);
    assertCanActOnMeetingMinutesEnvelope(ctx, row, userId);
    assertEditableDraft(row);
    if (input.expectedVersion !== undefined && row.version !== input.expectedVersion) {
      throw new DomainError('SIGN_VERSION_CONFLICT', 409, 'Envelope was modified concurrently', {
        version: row.version,
      });
    }

    const fileRow = await ctx.trx
      .selectFrom('ludy_kernel.file')
      .select(['id', 'storage_key', 'generation', 'sha256', 'content_type', 'source'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.newFileId)
      .executeTakeFirst();
    if (
      !fileRow ||
      !fileRow.storage_key ||
      !fileRow.generation ||
      !fileRow.sha256 ||
      fileRow.source !== 'sign_document' ||
      fileRow.content_type !== 'application/pdf' ||
      fileRow.sha256 !== input.newSha256
    ) {
      throw new DomainError(
        'SIGN_INVALID_SOURCE_FILE',
        422,
        'Transformed PDF file must be an ingested application/pdf with source sign_document',
      );
    }

    let targetDoc: { id: string; doc_index: number; page_count: number | null } | null = null;
    if (input.documentId) {
      const found = await ctx.trx
        .selectFrom('ludy_sign.envelope_document')
        .select(['id', 'doc_index', 'page_count'])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', row.id)
        .where('id', '=', input.documentId)
        .executeTakeFirst();
      if (!found) {
        throw new DomainError('SIGN_DOCUMENT_NOT_FOUND', 404, 'Packet document not found');
      }
      targetDoc = found;
    } else {
      const firstDoc = await ctx.trx
        .selectFrom('ludy_sign.envelope_document')
        .select(['id', 'doc_index', 'page_count'])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', row.id)
        .orderBy('doc_index', 'asc')
        .orderBy('id', 'asc')
        .executeTakeFirst();
      targetDoc = firstDoc ?? null;
    }

    const prevPageCount = targetDoc ? targetDoc.page_count : row.page_count;
    if (prevPageCount !== null) {
      for (const op of input.pages) {
        if (op.sourcePage > prevPageCount) {
          throw new DomainError(
            'SIGN_INVALID_PAGE_PREP',
            422,
            `Requested sourcePage ${op.sourcePage} exceeds document page count ${prevPageCount}`,
          );
        }
      }
    }

    let fieldsQuery = ctx.trx
      .selectFrom('ludy_sign.field')
      .select(['id', 'page_number'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', row.id);
    if (targetDoc) {
      if (targetDoc.doc_index === 1) {
        const docId = targetDoc.id;
        fieldsQuery = fieldsQuery.where((eb) =>
          eb.or([eb('document_id', '=', docId), eb('document_id', 'is', null)]),
        );
      } else {
        fieldsQuery = fieldsQuery.where('document_id', '=', targetDoc.id);
      }
    } else {
      fieldsQuery = fieldsQuery.where('document_id', 'is', null);
    }
    const existingFields = await fieldsQuery.execute();

    const opBySourcePage = new Map<number, { newPage: number; rotateDeg: 0 | 90 | 180 | 270 }>();
    for (let i = 0; i < input.pages.length; i += 1) {
      const op = input.pages[i];
      if (!op) continue;
      opBySourcePage.set(op.sourcePage, { newPage: i + 1, rotateDeg: op.rotateDeg });
    }

    let droppedFieldCount = 0;
    let remappedFieldCount = 0;
    const affectedPagesSet = new Set<number>();
    for (const field of existingFields) {
      const mapped = opBySourcePage.get(field.page_number);
      if (!mapped || mapped.rotateDeg !== 0) {
        droppedFieldCount += 1;
        affectedPagesSet.add(field.page_number);
      } else if (mapped.newPage !== field.page_number) {
        remappedFieldCount += 1;
      }
    }
    if (droppedFieldCount > 0 && !input.confirmDropAffectedFields) {
      const affectedPages = [...affectedPagesSet].sort((a, b) => a - b);
      throw new DomainError(
        'SIGN_PREP_AFFECTS_FIELDS',
        409,
        'Some placed fields sit on deleted or rotated pages and require confirmation to drop',
        { affectedFieldCount: droppedFieldCount, affectedPages },
      );
    }

    // Emit only reference IDs and numeric metadata (no free-form text with whitespace) so eventPayloadProblem() passes.
    await ctx.emit('sign.envelope.prep_pages_queued', {
      envelopeId: row.id,
      documentId: targetDoc?.id ?? null,
      expectedVersion: row.version,
      newFileId: fileRow.id,
      newSha256: fileRow.sha256,
      pages: input.pages,
      pageCount: input.pageCount,
      pageDimensions: input.pageDimensions,
      confirmDropAffectedFields: input.confirmDropAffectedFields,
      actedByUserId: userId,
    });

    ctx.audit({
      envelopeId: row.id,
      documentId: targetDoc?.id ?? null,
      fileId: fileRow.id,
      pageCount: input.pageCount,
      droppedFieldCount,
      remappedFieldCount,
    });

    return {
      envelopeId: row.id,
      documentId: targetDoc?.id ?? null,
      fileId: fileRow.id,
      sha256: fileRow.sha256,
      pageCount: input.pageCount,
      version: row.version + 1,
      droppedFieldCount,
      remappedFieldCount,
    };
  },
});

const baseSignCommands: SignCommandList = [
  envelopePrepPages,
  envelopePrepPagesRequest,
  envelopeCreate,
  envelopeArchiveExternal,
  envelopeCreateFollowup,
  envelopeDuplicate,
  envelopeInspectComplete,
  envelopeUpdate,
  envelopeSharedSummarySet,
  signerAdd,
  signerRemove,
  signerReorder,
  fieldSet,
  envelopeSend,
  signerCreateLink,
  signerStartSelfSign,
  signerCorrectRecipient,
  envelopeRemind,
  envelopeVoid,
  envelopeAcknowledgeDecline,
  envelopeSealComplete,
  envelopeExpireSweep,
  envelopePreExpiryRemindSweep,
  envelopeCadenceRemindSweep,
  orgCleanup,
  ...signPublicCommands,
  ...signDirectPublicCommands,
  ...signTemplateCommands,
  ...signCaCommands,
  ...signInPersonCommands,
  ...signKycCommands,
  ...signObligationCommands,
  ...signProfileCommands,
  ...signWebhookCommands,
  ...signAnchorCommands,
  ...signPlaybookCommands,
  ...signApiKeyCommands,
  ...signDocxConvertCommands,
  ...signDriveImportCommands,
  ...signEnvelopeDocumentCommands,
  ...signDepositCommands,
  ...signInstallmentCommands,
  ...signDossierCommands,
  ...signPageTextCommands,
  ...signChangeRequestCommands,
  ...signPostSealCommands,
  ...signCommentCommands,
  ...signBulkCommands,
  ...signApprovalCommands,
  ...signBrandingCommands,
  ...signFolderCommands,
  ...signClauseSnippetCommands,
  ...signMessagingCommands,
  ...signSealConfigCommands,
  ...signTemplateCatalogCommands,
  ...signReminderCommands,
  ...signScheduledSendCommands,
  ...signNotificationCommands,
  ...signFlowDraftCommands,
  ...signVyOpsDispatchCommands,
];

const ESIGN_QUOTA_COMMANDS: ReadonlySet<string> = new Set([
  'sign.envelope.create',
  'sign.envelope.create_followup',
  'sign.envelope.duplicate',
  'sign.envelope.create_revision',
  'sign.envelope.send',
  'sign.template.instantiate',
  'sign.envelope_draft.create_approved',
  'sign.docx_merge.complete',
  'sign.envelope.scheduled_send_run',
  'sign.bulk.process_recipient',
  'sign.bulk.send_merged_recipient',
]);

export interface SignBillingOptions {
  readonly billingSnapshot?: ResourceQuotaSnapshotReader | undefined;
}

export function buildSignCommands(options?: SignBillingOptions): SignCommandList {
  const snapshotReader = options?.billingSnapshot;
  if (!snapshotReader) return baseSignCommands;
  return baseSignCommands.map((cmd) => {
    if (!ESIGN_QUOTA_COMMANDS.has(cmd.name)) return cmd;
    return {
      ...cmd,
      handler: async (ctx, input) => {
        // Resolve commercial eSign quota before any DB query or row/advisory lock (Section 3.5 / 4.4).
        const quota = await resolveSoftHardQuota(snapshotReader, ctx.orgId, 'esignEnvelopesPerMonth');
        setContextEsignQuota(ctx, quota);
        return cmd.handler(ctx, input);
      },
    };
  });
}

export const signCommands: SignCommandList = buildSignCommands();
