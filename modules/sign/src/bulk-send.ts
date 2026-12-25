// SPDX-License-Identifier: AGPL-3.0-only
// eSign Slice 8a (#6296): Bulk Send from One Template commands and queries.
import { sql } from 'kysely';
import { z } from 'zod';
import { EXTRACT_LIMITS } from '@ludy/extract-contract';
import {
  SIGN_BULK_MAX_ACTIVE_BATCHES_PER_ORG,
  SIGN_BULK_MAX_RECIPIENTS_24H,
  SIGN_BULK_MAX_RETRY_ATTEMPTS,
  SIGN_BULK_MFA_THRESHOLD,
  SIGN_DOCX_MAX_VAR_VALUE_CHARS,
  SIGN_DOCX_VAR_KEY_PATTERN,
  SIGN_MAX_PAGES,
  isMailAddress,
  isReservedSignDocxTagKey,
  sanitizeBulkMergeValue,
  sanitizeBulkMultiLineText,
  sanitizeBulkSingleLineText,
  tableWrite,
  zId,
  zSignBulkCancelInput,
  zSignBulkCancelPendingInput,
  zSignBulkCreateInput,
  zSignBulkExportCsvInput,
  zSignBulkGetInput,
  zSignBulkListInput,
  zSignBulkMarkRecipientFailedInput,
  zSignBulkMintLinkInput,
  zSignBulkRetryFailedInput,
  zSignFieldType,
  type SignBulkAnomalyCounts,
  type SignBulkAnomalyReasonGroup,
  type SignBulkOpsStatus,
  type SignBulkStatusBreakdown,
  type SignBulkSummary,
} from '@ludy/kernel-contract';

type SignFieldType = z.infer<typeof zSignFieldType>;
import {
  DomainError,
  defineCommand,
  defineQuery,
  hasFreshMfa,
  type CommandContext,
} from '@ludy/kernel-runtime';
import { insertEnvelopeGuardingProjectAcceptance } from './acceptance.ts';
import { isSignAiStoppedOnTrx } from './ai.ts';
import { appendSigningEvent } from './events.ts';
import { signManifest } from './manifest.ts';
import { generateRawSigningToken, hashSigningToken } from './sealing.ts';
import {
  envelopeCadenceColumnsOf,
  readOrgReminderDefaults,
  resolveDefaultEnvelopeExpiry,
  type EnvelopeReminderCadenceDefaults,
  type OrgReminderDefaults,
} from './reminders.ts';
import { ENVELOPE_DEPOSIT_FREEZE_WRITE,
  MAIL_MESSAGE_WRITE,
  SIGNING_EVENT_WRITE,
  SIGNING_OTP_INVALIDATE_WRITE,
  SIGNING_TOKEN_WRITE,
  SIGN_READERS,
  SIGN_WRITERS,
  WEBHOOK_DELIVERY_ENQUEUE_WRITE,
  actorLabelOfCtx,
  assertSignSourceFileConfidentiality,
  assertSystemCommand,
  assertSystemQuery,
  assertUserQuery,
  assertValidEnvelopeExpiry,
  expireEnvelopeInTrx,
  formatSignMicroNorm,
  parseDetectedTags,
  parseFieldCondition,
  parseFieldFormula,
  parseFieldOptions,
  parseFieldValidation,
  parseSharedSummary,
  rethrowSignInvalidSigner,
  sendDraftEnvelope,
  serializeFieldValidation,
  toSignMicroNorm,
  userIdOf, type SignCommandList, type SignQueryList } from './shared.ts';
import { parseMergeVariables } from './templates.ts';

const BULK_SEND_WRITE = tableWrite(signManifest.tables, 'ludy_sign', 'bulk_send', [
  'org_id',
  'template_id',
  'template_version',
  'template_snapshot_json',
  'title',
  'subject',
  'message',
  'target_role_key',
  'delivery_mode',
  'require_email_otp',
  'allow_delegation',
  'expires_at',
  'source_kind',
  'status',
  'recipient_count',
  'sent_count',
  'failed_count',
  'cancelled_count',
  'ai_checked',
  'created_by',
  'started_at',
  'finished_at',
  'cancelled_at',
  'cancelled_by',
  'version',
  'created_at',
  'updated_at',
]);

const BULK_SEND_RECIPIENT_WRITE = tableWrite(signManifest.tables, 'ludy_sign', 'bulk_send_recipient', [
  'org_id',
  'bulk_send_id',
  'row_index',
  'recipient_name',
  'recipient_email',
  'recipient_phone',
  'crm_party_id',
  'merge_values_json',
  'envelope_id',
  'status',
  'error_code',
  'attempts',
  'processed_at',
  'created_at',
  'updated_at',
]);

const CLOSED_BULK_ERROR_CODES = new Set<string>([
  'SIGN_RECIPIENT_ERASED',
  'SIGN_ENVELOPE_EXPIRED',
  'SIGN_TEMPLATE_NOT_ELIGIBLE',
  'SIGN_BULK_TEMPLATE_VERSION_MISMATCH',
  'SIGN_DOCX_MERGE_FAILED',
  'SIGN_MAIL_FAILED',
  'SIGN_INVALID_SIGNER',
  'SIGN_FIELD_OUT_OF_BOUNDS',
  'SIGN_DOCUMENT_NOT_INSPECTED',
  'SIGN_BULK_DISPATCH_FAILED',
]);

export function mapClosedBulkErrorCode(rawCode: string | null | undefined): string {
  if (rawCode && CLOSED_BULK_ERROR_CODES.has(rawCode)) {
    return rawCode;
  }
  if (rawCode === 'SIGN_EMAIL_REQUIRED' || rawCode === 'SIGN_INVALID_EMAIL') {
    return 'SIGN_RECIPIENT_ERASED';
  }
  return 'SIGN_BULK_DISPATCH_FAILED';
}

interface EligibleDocSpec {
  tdId: string | null;
  docIndex: number;
  title: string;
  fileId: string;
  storageKey: string;
  generation: string;
  sourceSha256: string;
  sourceDocxFileId: string | null;
  sourceDocxStorageKey: string | null;
  sourceDocxGeneration: string | null;
  sourceDocxSha256: string | null;
  mergeVariables: string[];
  detectedTags: ReturnType<typeof parseDetectedTags>;
  inspectStatus: 'pending' | 'passed' | 'failed';
  pageCount: number | null;
  sizeBytes: number;
  needsDocxMerge: boolean;
}

interface EligibleTemplateBundle {
  template: {
    id: string;
    title: string;
    subject: string | null;
    message: string | null;
    routing_mode: 'parallel' | 'sequential';
    allow_delegation: boolean;
    source_file_id: string;
    source_storage_key: string;
    source_generation: string;
    source_sha256: string;
    inspect_status: 'pending' | 'passed' | 'failed';
    page_count: number | null;
    share_summary_with_signers: boolean;
    shared_summary_json: unknown;
    merge_variables_json: unknown;
    detected_tags_json: unknown;
    status: string;
    version: number;
  };
  targetRole: {
    id: string;
    role_key: string;
    signer_role: 'signer' | 'approver' | 'cc';
    role_label: string;
    routing_order: number;
    delivery_mode: 'link' | 'email';
    require_email_otp: boolean;
    fixed_user_id: string | null;
  };
  fixedRoles: Array<{
    id: string;
    role_key: string;
    signer_role: 'signer' | 'approver' | 'cc';
    role_label: string;
    routing_order: number;
    delivery_mode: 'link' | 'email';
    require_email_otp: boolean;
    fixed_user_id: string;
    name: string;
    email: string | null;
  }>;
  docs: EligibleDocSpec[];
  fields: Array<{
    id: string;
    template_role_id: string;
    doc_index: number;
    field_type: SignFieldType;
    page_number: number;
    x_norm: string;
    y_norm: string;
    w_norm: string;
    h_norm: string;
    label: string | null;
    required: boolean;
    font_size_pt: number | null;
    options_json: unknown;
    field_key: string | null;
    condition_json: unknown;
    formula_json: unknown;
    validation_json?: unknown;
  }>;
  mergeVariables: string[];
  anySourceDocx: boolean;
}

async function resolveFixedRoleProfiles(
  ctx: CommandContext,
  roles: ReadonlyArray<{
    id: string;
    role_key: string;
    signer_role: 'signer' | 'approver' | 'cc';
    role_label: string;
    routing_order: number;
    delivery_mode: 'link' | 'email';
    require_email_otp: boolean;
    fixed_user_id: string | null;
  }>,
): Promise<EligibleTemplateBundle['fixedRoles']> {
  const fixedUserIds = Array.from(
    new Set(
      roles
        .map((r) => r.fixed_user_id)
        .filter((uid): uid is string => typeof uid === 'string'),
    ),
  );
  const fixedProfileById = new Map<string, { name: string; email: string | null }>();
  if (fixedUserIds.length > 0) {
    if (ctx.actor.type === 'system') {
      for (const uid of fixedUserIds) {
        const { rows: writerCheck } = await sql<{ ok: boolean }>`
          SELECT ludy_sign.signer_token_writer_allowed(${ctx.orgId}::uuid, ${uid}::uuid) AS ok
        `.execute(ctx.trx);
        if (!writerCheck[0]?.ok) {
          throw new DomainError(
            'SIGN_INVALID_SIGNER',
            422,
            'Bound internal countersigner is no longer an active writer in this organization',
          );
        }
      }
      const { rows: emails } = await sql<{ user_id: string; email: string | null }>`
        SELECT user_id, email FROM ludy_kernel.member_emails(${fixedUserIds}::uuid[])
      `.execute(ctx.trx);
      for (const row of emails) {
        const email = row.email ? row.email.trim().toLowerCase() : null;
        fixedProfileById.set(row.user_id, { name: '', email });
      }
    } else {
      const memberRows = await ctx.trx
        .selectFrom('ludy_kernel.tenant_member')
        .select(['user_id'])
        .where('org_id', '=', ctx.orgId)
        .where('user_id', 'in', fixedUserIds)
        .where('role', 'in', ['owner', 'admin', 'member'])
        .execute();
      const allowedSet = new Set(memberRows.map((m) => m.user_id));
      for (const uid of fixedUserIds) {
        if (!allowedSet.has(uid)) {
          throw new DomainError(
            'SIGN_INVALID_SIGNER',
            422,
            'Bound internal countersigner is no longer an active writer in this organization',
          );
        }
      }
      const { rows: profiles } = await sql<{ user_id: string; display_name: string | null; email: string | null }>`
        SELECT user_id, display_name, email FROM ludy_kernel.member_profiles(${fixedUserIds}::uuid[])
      `.execute(ctx.trx);
      for (const p of profiles) {
        const name = (p.display_name ?? p.email ?? 'Member').trim() || 'Member';
        const email = p.email ? p.email.trim().toLowerCase() : null;
        fixedProfileById.set(p.user_id, { name, email });
      }
    }
    for (const uid of fixedUserIds) {
      if (!fixedProfileById.has(uid)) {
        throw new DomainError('SIGN_INVALID_SIGNER', 422, 'Bound internal countersigner profile not found');
      }
    }
  }

  return roles.map((r) => {
    const uid = r.fixed_user_id!;
    const profile = fixedProfileById.get(uid)!;
    const fallbackName = (profile.name || r.role_label || profile.email || 'Member').trim() || 'Member';
    return {
      ...r,
      fixed_user_id: uid,
      name: fallbackName,
      email: profile.email,
    };
  });
}

async function resolveBulkTemplateEligibility(
  ctx: CommandContext,
  templateId: string,
  requestedRoleKey?: string,
): Promise<EligibleTemplateBundle> {
  const tpl = await ctx.trx
    .selectFrom('ludy_sign.template')
    .select([
      'id',
      'title',
      'subject',
      'message',
      'routing_mode',
      'allow_delegation',
      'source_file_id',
      'source_storage_key',
      'source_generation',
      'source_sha256',
      'inspect_status',
      'page_count',
      'share_summary_with_signers',
      'shared_summary_json',
      'merge_variables_json',
      'detected_tags_json',
      'status',
      'version',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', templateId)
    .forShare()
    .executeTakeFirst();
  if (!tpl) {
    throw new DomainError('SIGN_TEMPLATE_NOT_FOUND', 404, 'Template not found');
  }
  if (tpl.status !== 'active') {
    throw new DomainError('SIGN_TEMPLATE_NOT_ACTIVE', 409, 'Only active templates can be used for bulk send');
  }
  if (tpl.inspect_status !== 'passed' || tpl.page_count === null) {
    throw new DomainError('SIGN_DOCUMENT_NOT_INSPECTED', 409, 'Template PDF must pass inspection before bulk send');
  }

  const defaultApprover = await ctx.trx
    .selectFrom('ludy_sign.template_approver')
    .select(['id'])
    .where('org_id', '=', ctx.orgId)
    .where('template_id', '=', tpl.id)
    .limit(1)
    .executeTakeFirst();
  if (defaultApprover) {
    throw new DomainError(
      'SIGN_BULK_TEMPLATE_REQUIRES_APPROVAL',
      422,
      'Templates with pre-send internal approvers cannot be used for bulk send',
    );
  }

  const tdRows = await ctx.trx
    .selectFrom('ludy_sign.template_document as td')
    .leftJoin('ludy_kernel.file as f', (join) =>
      join.onRef('f.org_id', '=', 'td.org_id').onRef('f.id', '=', 'td.file_id'),
    )
    .select([
      'td.id',
      'td.doc_index',
      'td.title',
      'td.file_id',
      'td.storage_key',
      'td.generation',
      'td.source_sha256',
      'td.source_docx_file_id',
      'td.source_docx_storage_key',
      'td.source_docx_generation',
      'td.source_docx_sha256',
      'td.merge_variables_json',
      'td.detected_tags_json',
      'td.inspect_status',
      'td.page_count',
      'f.size_bytes',
    ])
    .where('td.org_id', '=', ctx.orgId)
    .where('td.template_id', '=', tpl.id)
    .orderBy('td.doc_index', 'asc')
    .orderBy('td.id', 'asc')
    .forShare('td')
    .execute();

  const baseFileSizeRow =
    tdRows.length === 0
      ? await ctx.trx
          .selectFrom('ludy_kernel.file')
          .select(['size_bytes'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', tpl.source_file_id)
          .executeTakeFirst()
      : undefined;

  const rawDocs =
    tdRows.length > 0
      ? tdRows.map((d) => ({
          tdId: d.id,
          docIndex: d.doc_index,
          title: d.title,
          fileId: d.file_id,
          storageKey: d.storage_key,
          generation: d.generation,
          sourceSha256: d.source_sha256,
          sourceDocxFileId: d.source_docx_file_id,
          sourceDocxStorageKey: d.source_docx_storage_key,
          sourceDocxGeneration: d.source_docx_generation,
          sourceDocxSha256: d.source_docx_sha256,
          mergeVariables: parseMergeVariables(d.merge_variables_json),
          detectedTags: parseDetectedTags(d.detected_tags_json, null),
          inspectStatus: d.inspect_status,
          pageCount: d.page_count,
          sizeBytes: Number(d.size_bytes ?? 0),
        }))
      : [
          {
            tdId: null,
            docIndex: 1,
            title: tpl.title,
            fileId: tpl.source_file_id,
            storageKey: tpl.source_storage_key,
            generation: tpl.source_generation,
            sourceSha256: tpl.source_sha256,
            sourceDocxFileId: null,
            sourceDocxStorageKey: null,
            sourceDocxGeneration: null,
            sourceDocxSha256: null,
            mergeVariables: parseMergeVariables(tpl.merge_variables_json),
            detectedTags: parseDetectedTags(tpl.detected_tags_json, null),
            inspectStatus: tpl.inspect_status,
            pageCount: tpl.page_count,
            sizeBytes: Number(baseFileSizeRow?.size_bytes ?? 0),
          },
        ];

  if (tdRows.length === 0) {
    const tplDocxRow = await ctx.trx
      .selectFrom('ludy_sign.template')
      .select([
        'source_docx_file_id',
        'source_docx_storage_key',
        'source_docx_generation',
        'source_docx_sha256',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', tpl.id)
      .executeTakeFirst();
    if (tplDocxRow && rawDocs[0]) {
      rawDocs[0].sourceDocxFileId = tplDocxRow.source_docx_file_id;
      rawDocs[0].sourceDocxStorageKey = tplDocxRow.source_docx_storage_key;
      rawDocs[0].sourceDocxGeneration = tplDocxRow.source_docx_generation;
      rawDocs[0].sourceDocxSha256 = tplDocxRow.source_docx_sha256;
    }
  }

  for (const d of rawDocs) {
    if (d.inspectStatus !== 'passed' || d.pageCount === null) {
      throw new DomainError('SIGN_DOCUMENT_NOT_INSPECTED', 409, 'All template documents must pass PDF inspection before bulk send');
    }
    await assertSignSourceFileConfidentiality(ctx, {
      fileId: d.fileId,
      storageKey: d.storageKey,
      sourceKind: 'standalone',
      sourceId: null,
      envelopeCreatedAt: ctx.now,
      allowTemplate: true,
    });
    if (d.sourceDocxFileId) {
      await assertSignSourceFileConfidentiality(ctx, {
        fileId: d.sourceDocxFileId,
        ...(d.sourceDocxStorageKey ? { storageKey: d.sourceDocxStorageKey } : {}),
        sourceKind: 'standalone',
        sourceId: null,
        envelopeCreatedAt: ctx.now,
        allowTemplate: true,
      });
    }
  }

  const totalPages = rawDocs.reduce((acc, d) => acc + (d.pageCount ?? 0), 0);
  if (totalPages > SIGN_MAX_PAGES) {
    throw new DomainError('SIGN_PAGE_LIMIT_EXCEEDED', 422, `Total pages (${totalPages}) exceed ${SIGN_MAX_PAGES} page limit`);
  }
  const totalBytes = rawDocs.reduce((acc, d) => acc + d.sizeBytes, 0);
  if (totalBytes > EXTRACT_LIMITS.maxFileBytes) {
    throw new DomainError('SIGN_PACKET_SIZE_LIMIT', 422, 'Total PDF size across template documents exceeds 25 MiB limit');
  }

  const roles = await ctx.trx
    .selectFrom('ludy_sign.template_role')
    .select([
      'id',
      'role_key',
      'signer_role',
      'role_label',
      'routing_order',
      'delivery_mode',
      'require_email_otp',
      'fixed_user_id',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('template_id', '=', tpl.id)
    .orderBy('routing_order', 'asc')
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .execute();

  const activeRoles = roles.filter((r) => r.signer_role !== 'cc');
  const dynamicRoles = activeRoles.filter((r) => r.fixed_user_id === null);
  if (dynamicRoles.length !== 1) {
    throw new DomainError(
      'SIGN_BULK_TEMPLATE_INVALID_ROLES',
      422,
      'Bulk send requires a template with exactly one unassigned signer or approver role',
    );
  }
  const targetRole = dynamicRoles[0]!;
  if (requestedRoleKey !== undefined && requestedRoleKey !== targetRole.role_key) {
    throw new DomainError(
      'SIGN_INVALID_ROLE',
      422,
      `Target role ${requestedRoleKey} does not match template dynamic role ${targetRole.role_key}`,
    );
  }

  const otherActiveRoles = activeRoles.filter((r) => r.id !== targetRole.id);
  if (otherActiveRoles.some((r) => r.fixed_user_id === null)) {
    throw new DomainError(
      'SIGN_BULK_TEMPLATE_INVALID_ROLES',
      422,
      'All additional signer or approver roles must be bound to an active internal writer',
    );
  }

  const fixedRoles = await resolveFixedRoleProfiles(ctx, otherActiveRoles);

  const fields = await ctx.trx
    .selectFrom('ludy_sign.template_field')
    .select([
      'id',
      'template_role_id',
      'doc_index',
      'field_type',
      'page_number',
      'x_norm',
      'y_norm',
      'w_norm',
      'h_norm',
      'label',
      'required',
      'font_size_pt',
      'options_json',
      'field_key',
      'condition_json',
      'formula_json',
      'validation_json',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('template_id', '=', tpl.id)
    .orderBy('doc_index', 'asc')
    .orderBy('page_number', 'asc')
    .orderBy('id', 'asc')
    .execute();

  const sigCountByRole = new Map<string, number>();
  for (const f of fields) {
    if (f.field_type === 'signature' || f.field_type === 'stamp') {
      sigCountByRole.set(f.template_role_id, (sigCountByRole.get(f.template_role_id) ?? 0) + 1);
    }
  }
  for (const r of activeRoles) {
    if (r.signer_role === 'signer' && (sigCountByRole.get(r.id) ?? 0) < 1) {
      throw new DomainError(
        'SIGN_SIGNATURE_FIELD_REQUIRED',
        409,
        `Template signer role ${r.role_key} requires at least one signature or stamp field`,
      );
    }
  }

  const unionVars: string[] = [];
  const unionSet = new Set<string>();
  for (const d of rawDocs) {
    for (const v of d.mergeVariables) {
      if (!unionSet.has(v)) {
        unionSet.add(v);
        unionVars.push(v);
      }
    }
  }
  const mergeVariables = unionVars.length > 0 ? unionVars : parseMergeVariables(tpl.merge_variables_json);
  const anySourceDocx = rawDocs.some((d) => d.sourceDocxFileId !== null);
  const docs: EligibleDocSpec[] = rawDocs.map((d) => ({
    ...d,
    needsDocxMerge: Boolean(
      d.sourceDocxFileId &&
        d.sourceDocxStorageKey &&
        d.sourceDocxGeneration &&
        d.sourceDocxSha256 &&
        (d.mergeVariables.length > 0 || (rawDocs.length === 1 && mergeVariables.length > 0)),
    ),
  }));

  return {
    template: tpl,
    targetRole,
    fixedRoles,
    docs,
    fields,
    mergeVariables,
    anySourceDocx,
  };
}

function buildBulkTemplateSnapshot(
  bundle: EligibleTemplateBundle,
  reminderDefaults: OrgReminderDefaults,
): Record<string, unknown> {
  return {
    template: bundle.template,
    targetRole: bundle.targetRole,
    fixedRoles: bundle.fixedRoles.map((r) => ({
      id: r.id,
      role_key: r.role_key,
      signer_role: r.signer_role,
      role_label: r.role_label,
      routing_order: r.routing_order,
      delivery_mode: r.delivery_mode,
      require_email_otp: r.require_email_otp,
      fixed_user_id: r.fixed_user_id,
    })),
    docs: bundle.docs,
    fields: bundle.fields,
    mergeVariables: bundle.mergeVariables,
    anySourceDocx: bundle.anySourceDocx,
    reminderDefaults,
  };
}

async function resolveBatchTemplateBundle(
  ctx: CommandContext,
  batch: {
    template_id: string;
    target_role_key: string;
    template_version: number;
    template_snapshot_json: unknown;
  },
): Promise<EligibleTemplateBundle> {
  const liveTpl = await ctx.trx
    .selectFrom('ludy_sign.template')
    .select(['id', 'status', 'version'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', batch.template_id)
    .forShare()
    .executeTakeFirst();
  if (!liveTpl || liveTpl.status !== 'active') {
    throw new DomainError(
      'SIGN_TEMPLATE_NOT_ELIGIBLE',
      409,
      'Template is no longer active for bulk dispatch',
    );
  }
  if (liveTpl.version !== batch.template_version) {
    throw new DomainError(
      'SIGN_BULK_TEMPLATE_VERSION_MISMATCH',
      409,
      'Template version changed after the bulk batch was approved',
    );
  }

  const snap =
    batch.template_snapshot_json &&
    typeof batch.template_snapshot_json === 'object' &&
    !Array.isArray(batch.template_snapshot_json)
      ? (batch.template_snapshot_json as {
          template?: EligibleTemplateBundle['template'];
          targetRole?: EligibleTemplateBundle['targetRole'];
          fixedRoles?: Array<{
            id: string;
            role_key: string;
            signer_role: 'signer' | 'approver' | 'cc';
            role_label: string;
            routing_order: number;
            delivery_mode: 'link' | 'email';
            require_email_otp: boolean;
            fixed_user_id: string | null;
          }>;
          docs?: EligibleDocSpec[];
          fields?: EligibleTemplateBundle['fields'];
          mergeVariables?: string[];
          anySourceDocx?: boolean;
        })
      : null;

  if (
    !snap ||
    !snap.template ||
    !snap.targetRole ||
    !Array.isArray(snap.fixedRoles) ||
    !Array.isArray(snap.docs) ||
    !Array.isArray(snap.fields) ||
    !Array.isArray(snap.mergeVariables) ||
    snap.docs.length === 0
  ) {
    return resolveBulkTemplateEligibility(ctx, batch.template_id, batch.target_role_key);
  }

  for (const d of snap.docs) {
    await assertSignSourceFileConfidentiality(ctx, {
      fileId: d.fileId,
      storageKey: d.storageKey,
      sourceKind: 'standalone',
      sourceId: null,
      envelopeCreatedAt: ctx.now,
      allowTemplate: true,
    });
    if (d.sourceDocxFileId) {
      await assertSignSourceFileConfidentiality(ctx, {
        fileId: d.sourceDocxFileId,
        ...(d.sourceDocxStorageKey ? { storageKey: d.sourceDocxStorageKey } : {}),
        sourceKind: 'standalone',
        sourceId: null,
        envelopeCreatedAt: ctx.now,
        allowTemplate: true,
      });
    }
  }
  const fixedRoles = await resolveFixedRoleProfiles(ctx, snap.fixedRoles);
  return {
    template: snap.template,
    targetRole: snap.targetRole,
    fixedRoles,
    docs: snap.docs,
    fields: snap.fields,
    mergeVariables: snap.mergeVariables,
    anySourceDocx: Boolean(snap.anySourceDocx),
  };
}

async function acquireOrgBulkCapacityLock(
  ctx: CommandContext,
  additionalRecipients24h: number,
): Promise<void> {
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`sign.bulk.create:${ctx.orgId}`}, 0))`.execute(
    ctx.trx,
  );

  const activeBatches = await ctx.trx
    .selectFrom('ludy_sign.bulk_send')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('status', 'in', ['queued', 'processing'])
    .execute();
  if (activeBatches.length >= SIGN_BULK_MAX_ACTIVE_BATCHES_PER_ORG) {
    throw new DomainError(
      'SIGN_BULK_ACTIVE_LIMIT',
      429,
      `At most ${SIGN_BULK_MAX_ACTIVE_BATCHES_PER_ORG} active bulk send batches are allowed per organization`,
    );
  }

  if (additionalRecipients24h > 0) {
    const windowStart = new Date(ctx.now.getTime() - 24 * 3_600_000);
    const { rows: dailyRows } = await sql<{ total_count: string | number }>`
      SELECT COALESCE(
        pg_catalog.sum(
          CASE
            WHEN status = 'cancelled' THEN sent_count
            ELSE recipient_count
          END
        ),
        0
      )::bigint AS total_count
      FROM ludy_sign.bulk_send
      WHERE org_id = ${ctx.orgId}::uuid
        AND created_at >= ${windowStart}::timestamptz
    `.execute(ctx.trx);
    const existing24h = Number(dailyRows[0]?.total_count ?? 0);
    if (existing24h + additionalRecipients24h > SIGN_BULK_MAX_RECIPIENTS_24H) {
      throw new DomainError(
        'SIGN_BULK_DAILY_LIMIT',
        429,
        `Bulk send limit of ${SIGN_BULK_MAX_RECIPIENTS_24H} recipients per 24 hours exceeded`,
      );
    }
  }
}

function validateAndSanitizeMergeValues(
  rawMergeValues: Record<string, string> | undefined,
  bundle: Pick<EligibleTemplateBundle, 'mergeVariables' | 'anySourceDocx'>,
): Record<string, string> | null {
  const entries = rawMergeValues ? Object.entries(rawMergeValues) : [];
  const sanitized: Record<string, string> = {};
  if (entries.length > 0) {
    if (!bundle.anySourceDocx) {
      throw new DomainError(
        'SIGN_MERGE_NO_SOURCE_DOCX',
        422,
        'Template does not retain a source Word (.docx) document for merge rendering',
      );
    }
    if (entries.length > 40) {
      throw new DomainError('SIGN_INVALID_MERGE_VARIABLE', 422, 'At most 40 merge variables allowed per recipient');
    }
    const allowedKeys = new Set(bundle.mergeVariables);
    for (const [key, rawVal] of entries) {
      if (!SIGN_DOCX_VAR_KEY_PATTERN.test(key) || isReservedSignDocxTagKey(key)) {
        throw new DomainError('SIGN_INVALID_MERGE_VARIABLE', 422, `Invalid merge variable key: ${key}`);
      }
      if (!allowedKeys.has(key)) {
        throw new DomainError('SIGN_INVALID_MERGE_VARIABLE', 422, `Unknown merge variable key: ${key}`);
      }
      const clean = sanitizeBulkMergeValue(rawVal).value;
      if (clean.length > SIGN_DOCX_MAX_VAR_VALUE_CHARS) {
        throw new DomainError(
          'SIGN_INVALID_MERGE_VARIABLE',
          422,
          `Merge variable ${key} exceeds ${SIGN_DOCX_MAX_VAR_VALUE_CHARS} characters`,
        );
      }
      sanitized[key] = clean;
    }
  }

  if (bundle.anySourceDocx && bundle.mergeVariables.length > 0) {
    for (const requiredKey of bundle.mergeVariables) {
      if (!sanitized[requiredKey]) {
        throw new DomainError(
          'SIGN_MISSING_MERGE_VARIABLE',
          422,
          `Recipient is missing required merge variable: ${requiredKey}`,
        );
      }
    }
  }

  return Object.keys(sanitized).length > 0 ? sanitized : null;
}

async function recomputeBulkBatchState(
  ctx: CommandContext,
  batch: {
    id: string;
    status: string;
    recipient_count: number;
    finished_at: Date | string | null;
    version: number;
  },
): Promise<{
  status: 'queued' | 'processing' | 'completed' | 'partial_failure' | 'failed' | 'cancelled';
  sentCount: number;
  failedCount: number;
  cancelledCount: number;
  version: number;
}> {
  const rows = await ctx.trx
    .selectFrom('ludy_sign.bulk_send_recipient')
    .select(['status'])
    .where('org_id', '=', ctx.orgId)
    .where('bulk_send_id', '=', batch.id)
    .execute();

  let sentCount = 0;
  let failedCount = 0;
  let cancelledCount = 0;
  let pendingCount = 0;

  for (const r of rows) {
    if (r.status === 'sent') sentCount += 1;
    else if (r.status === 'failed') failedCount += 1;
    else if (r.status === 'cancelled') cancelledCount += 1;
    else pendingCount += 1;
  }

  let nextStatus: 'queued' | 'processing' | 'completed' | 'partial_failure' | 'failed' | 'cancelled';
  let finishedAt: Date | string | null = batch.finished_at;
  if (batch.status === 'cancelled') {
    nextStatus = 'cancelled';
    if (pendingCount === 0 && !finishedAt) {
      finishedAt = ctx.now;
    }
  } else if (pendingCount > 0) {
    nextStatus = 'processing';
    finishedAt = null;
  } else {
    finishedAt = ctx.now;
    if (sentCount > 0 && failedCount === 0) {
      nextStatus = 'completed';
    } else if (sentCount > 0 && failedCount > 0) {
      nextStatus = 'partial_failure';
    } else if (cancelledCount === batch.recipient_count) {
      nextStatus = 'cancelled';
    } else {
      nextStatus = 'failed';
    }
  }

  const nextVersion = batch.version + 1;
  await ctx.trx
    .updateTable('ludy_sign.bulk_send')
    .set({
      status: nextStatus,
      sent_count: sentCount,
      failed_count: failedCount,
      cancelled_count: cancelledCount,
      finished_at: finishedAt,
      version: nextVersion,
      updated_at: ctx.now,
    })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', batch.id)
    .execute();

  return {
    status: nextStatus,
    sentCount,
    failedCount,
    cancelledCount,
    version: nextVersion,
  };
}

function toBulkSummary(row: {
  id: string;
  template_id: string;
  title: string;
  subject: string | null;
  message: string | null;
  target_role_key: string;
  delivery_mode: 'link' | 'email';
  require_email_otp: boolean;
  allow_delegation: boolean;
  expires_at: Date | string | null;
  source_kind: 'csv' | 'xlsx' | 'crm' | 'manual';
  status: 'queued' | 'processing' | 'completed' | 'partial_failure' | 'failed' | 'cancelled';
  recipient_count: number;
  sent_count: number;
  failed_count: number;
  cancelled_count: number;
  ai_checked: boolean;
  created_by: string;
  started_at: Date | string | null;
  finished_at: Date | string | null;
  cancelled_at: Date | string | null;
  cancelled_by: string | null;
  version: number;
  created_at: Date | string;
  updated_at: Date | string;
}): SignBulkSummary {
  return {
    id: row.id,
    templateId: row.template_id,
    title: row.title,
    subject: row.subject,
    message: row.message,
    targetRoleKey: row.target_role_key,
    deliveryMode: row.delivery_mode,
    requireEmailOtp: row.require_email_otp,
    allowDelegation: row.allow_delegation,
    expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : null,
    sourceKind: row.source_kind,
    status: row.status,
    recipientCount: row.recipient_count,
    sentCount: row.sent_count,
    failedCount: row.failed_count,
    cancelledCount: row.cancelled_count,
    aiChecked: row.ai_checked,
    createdBy: row.created_by,
    startedAt: row.started_at ? new Date(row.started_at).toISOString() : null,
    finishedAt: row.finished_at ? new Date(row.finished_at).toISOString() : null,
    cancelledAt: row.cancelled_at ? new Date(row.cancelled_at).toISOString() : null,
    cancelledBy: row.cancelled_by,
    version: row.version,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

const bulkSendCreate = defineCommand({
  name: 'sign.bulk.create',
  input: zSignBulkCreateInput,
  risk: 'R2',
  sideEffect: 'external',
  access: SIGN_WRITERS,
  target: (input) => ({ type: 'sign.template', id: input.templateId }),
  writes: [BULK_SEND_WRITE, BULK_SEND_RECIPIENT_WRITE],
  handler: async (ctx, input) => {
    const userId = userIdOf(ctx);
    if (input.confirmedCount !== input.recipients.length) {
      throw new DomainError(
        'SIGN_BULK_CONFIRM_MISMATCH',
        422,
        'Confirmed recipient count must match the submitted recipient list',
      );
    }
    // Consistent with packages/kernel/src/{extension,mcp,mcp-wake}.ts and ADR-0047 point 10:
    // require a fresh MFA timestamp only when the user has a verified second factor (aal2).
    // This assumes AUTH_SESSION_CHECK=db resolves enrolled users to aal2, so OPCs without 2FA are not blocked.
    if (
      input.recipients.length > SIGN_BULK_MFA_THRESHOLD &&
      ctx.actor.type === 'user' &&
      ctx.actor.aal === 'aal2' &&
      !hasFreshMfa(ctx.actor)
    ) {
      throw new DomainError(
        'STEP_UP_REQUIRED',
        403,
        'Cần xác thực hai lớp (MFA) trong 5 phút gần nhất để gửi hàng loạt trên 25 người nhận',
      );
    }

    const reminderDefaults = await readOrgReminderDefaults(ctx.trx, ctx.orgId);
    const expiresAt = resolveDefaultEnvelopeExpiry(input.expiresAt, reminderDefaults.default_expiry_days, ctx.now);
    assertValidEnvelopeExpiry(expiresAt, ctx.now);

    await acquireOrgBulkCapacityLock(ctx, input.recipients.length);

    const bundle = await resolveBulkTemplateEligibility(ctx, input.templateId, input.targetRoleKey);
    if (
      input.expectedTemplateVersion !== undefined &&
      bundle.template.version !== input.expectedTemplateVersion
    ) {
      throw new DomainError(
        'SIGN_TEMPLATE_VERSION_MISMATCH',
        409,
        'Template version changed before launching the bulk send batch',
      );
    }
    const effectiveRequireEmailOtp = input.requireEmailOtp ?? bundle.targetRole.require_email_otp;

    const title = sanitizeBulkSingleLineText(input.title);
    if (!title || title.length > 300) {
      throw new DomainError('VALIDATION', 422, 'Bulk send title must be between 1 and 300 characters');
    }
    const subject =
      input.subject === undefined
        ? bundle.template.subject
        : input.subject === null
          ? null
          : sanitizeBulkSingleLineText(input.subject) || null;
    const message =
      input.message === undefined
        ? bundle.template.message
        : input.message === null
          ? null
          : sanitizeBulkMultiLineText(input.message) || null;

    const seenEmails = new Set<string>();
    const preparedRecipients = input.recipients.map((rec, idx) => {
      const name = sanitizeBulkSingleLineText(rec.name);
      if (!name || name.length > 200) {
        throw new DomainError('SIGN_INVALID_SIGNER', 422, `Recipient row ${idx + 1} has an invalid name`);
      }
      const rawEmail = rec.email ? sanitizeBulkSingleLineText(rec.email).toLowerCase() : '';
      if ((input.deliveryMode === 'email' || effectiveRequireEmailOtp) && !rawEmail) {
        throw new DomainError('SIGN_EMAIL_REQUIRED', 422, `Recipient row ${idx + 1} requires an email address`);
      }
      if (rawEmail) {
        if (rawEmail.length > 320 || !isMailAddress(rawEmail)) {
          throw new DomainError('SIGN_INVALID_EMAIL', 422, `Recipient row ${idx + 1} has an invalid email address`);
        }
        if (seenEmails.has(rawEmail)) {
          throw new DomainError(
            'SIGN_DUPLICATE_RECIPIENT_EMAIL',
            422,
            `Duplicate recipient email in bulk batch at row ${idx + 1}`,
          );
        }
        seenEmails.add(rawEmail);
      }
      const phone = rec.phone ? sanitizeBulkSingleLineText(rec.phone).slice(0, 40) || null : null;
      const cleanMerge = validateAndSanitizeMergeValues(rec.mergeValues, bundle);

      return {
        rowIndex: idx + 1,
        name,
        email: rawEmail || null,
        phone,
        crmPartyId: rec.crmPartyId ?? null,
        mergeValuesJson: cleanMerge ? JSON.stringify(cleanMerge) : null,
      };
    });

    const batch = await ctx.trx
      .insertInto('ludy_sign.bulk_send')
      .values({
        org_id: ctx.orgId,
        template_id: bundle.template.id,
        template_version: bundle.template.version,
        template_snapshot_json: JSON.stringify(buildBulkTemplateSnapshot(bundle, reminderDefaults)),
        title,
        subject,
        message,
        target_role_key: bundle.targetRole.role_key,
        delivery_mode: input.deliveryMode,
        require_email_otp: effectiveRequireEmailOtp,
        allow_delegation: input.allowDelegation,
        expires_at: expiresAt,
        source_kind: input.sourceKind,
        status: 'queued',
        recipient_count: preparedRecipients.length,
        sent_count: 0,
        failed_count: 0,
        cancelled_count: 0,
        ai_checked: input.aiChecked,
        created_by: userId,
        version: 1,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id', 'status', 'recipient_count', 'version', 'created_at'])
      .executeTakeFirstOrThrow();

    await ctx.trx
      .insertInto('ludy_sign.bulk_send_recipient')
      .values(
        preparedRecipients.map((r) => ({
          org_id: ctx.orgId,
          bulk_send_id: batch.id,
          row_index: r.rowIndex,
          recipient_name: r.name,
          recipient_email: r.email,
          recipient_phone: r.phone,
          crm_party_id: r.crmPartyId,
          merge_values_json: r.mergeValuesJson,
          status: 'queued' as const,
          attempts: 0,
          created_at: ctx.now,
          updated_at: ctx.now,
        })),
      )
      .execute();

    await ctx.emit('sign.bulk.queued', {
      bulkSendId: batch.id,
    });

    ctx.audit({
      bulkSendId: batch.id,
      templateId: bundle.template.id,
      deliveryMode: input.deliveryMode,
      recipientCount: preparedRecipients.length,
      sourceKind: input.sourceKind,
      aiChecked: input.aiChecked,
    });

    return {
      bulkSendId: batch.id,
      status: batch.status,
      recipientCount: batch.recipient_count,
      version: batch.version,
      createdAt: new Date(batch.created_at).toISOString(),
    };
  },
});

const bulkSendCancel = defineCommand({
  name: 'sign.bulk.cancel',
  input: zSignBulkCancelInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: SIGN_WRITERS,
  target: (input) => ({ type: 'sign.bulk_send', id: input.bulkSendId }),
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'bulk_send', [
      'status',
      'cancelled_at',
      'cancelled_by',
      'finished_at',
      'cancelled_count',
      'version',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'bulk_send_recipient', ['status', 'updated_at']),
  ],
  handler: async (ctx, input) => {
    const userId = userIdOf(ctx);
    const batch = await ctx.trx
      .selectFrom('ludy_sign.bulk_send')
      .select(['id', 'status', 'created_by', 'cancelled_count', 'finished_at', 'version'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.bulkSendId)
      .forUpdate()
      .executeTakeFirst();
    if (!batch) {
      throw new DomainError('SIGN_BULK_NOT_FOUND', 404, 'Bulk send batch not found');
    }
    if (ctx.role !== 'owner' && ctx.role !== 'admin' && batch.created_by !== userId) {
      throw new DomainError(
        'SIGN_FORBIDDEN',
        403,
        'Only the batch creator, organization owner, or admin can cancel a bulk send',
      );
    }
    if (batch.status === 'cancelled') {
      return {
        bulkSendId: batch.id,
        status: 'cancelled' as const,
        cancelledCount: batch.cancelled_count,
        version: batch.version,
      };
    }
    if (batch.status !== 'queued' && batch.status !== 'processing') {
      throw new DomainError('SIGN_BULK_NOT_ACTIVE', 409, 'Only queued or processing bulk send batches can be cancelled');
    }

    const recipients = await ctx.trx
      .selectFrom('ludy_sign.bulk_send_recipient')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('bulk_send_id', '=', batch.id)
      .orderBy('row_index', 'asc')
      .forUpdate()
      .execute();

    const queuedIds = recipients.filter((r) => r.status === 'queued').map((r) => r.id);
    if (queuedIds.length > 0) {
      await ctx.trx
        .updateTable('ludy_sign.bulk_send_recipient')
        .set({ status: 'cancelled', updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('bulk_send_id', '=', batch.id)
        .where('id', 'in', queuedIds)
        .execute();
    }

    const mergingCount = recipients.filter((r) => r.status === 'merging').length;
    const alreadyCancelled = recipients.filter((r) => r.status === 'cancelled').length;
    const totalCancelled = alreadyCancelled + queuedIds.length;
    const nextVersion = batch.version + 1;

    await ctx.trx
      .updateTable('ludy_sign.bulk_send')
      .set({
        status: 'cancelled',
        cancelled_at: ctx.now,
        cancelled_by: userId,
        cancelled_count: totalCancelled,
        finished_at: mergingCount === 0 ? ctx.now : batch.finished_at,
        version: nextVersion,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', batch.id)
      .execute();

    ctx.audit({
      bulkSendId: batch.id,
      cancelledCount: queuedIds.length,
      totalCancelled,
      mergingRemaining: mergingCount,
    });

    return {
      bulkSendId: batch.id,
      status: 'cancelled' as const,
      cancelledCount: totalCancelled,
      version: nextVersion,
    };
  },
});

const bulkSendCancelPending = defineCommand({
  name: 'sign.bulk.cancel_pending',
  input: zSignBulkCancelPendingInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: SIGN_WRITERS,
  target: (input) => ({ type: 'sign.bulk_send', id: input.bulkSendId }),
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'bulk_send', [
      'status',
      'cancelled_at',
      'cancelled_by',
      'finished_at',
      'cancelled_count',
      'version',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'bulk_send_recipient', ['status', 'updated_at']),
  ],
  handler: async (ctx, input) => {
    const userId = userIdOf(ctx);
    const batch = await ctx.trx
      .selectFrom('ludy_sign.bulk_send')
      .select(['id', 'status', 'created_by', 'cancelled_count', 'finished_at', 'version'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.bulkSendId)
      .forUpdate()
      .executeTakeFirst();
    if (!batch) {
      throw new DomainError('SIGN_BULK_NOT_FOUND', 404, 'Bulk send batch not found');
    }
    if (ctx.role !== 'owner' && ctx.role !== 'admin' && batch.created_by !== userId) {
      throw new DomainError(
        'SIGN_FORBIDDEN',
        403,
        'Only the batch creator, organization owner, or admin can cancel pending bulk send recipients',
      );
    }
    if (batch.status === 'cancelled') {
      const mergingRows = await ctx.trx
        .selectFrom('ludy_sign.bulk_send_recipient')
        .select(['id'])
        .where('org_id', '=', ctx.orgId)
        .where('bulk_send_id', '=', batch.id)
        .where('status', '=', 'merging')
        .execute();
      return {
        bulkSendId: batch.id,
        status: 'cancelled' as const,
        cancelledCount: batch.cancelled_count,
        remainingMergingCount: mergingRows.length,
        version: batch.version,
      };
    }
    if (batch.status !== 'queued' && batch.status !== 'processing') {
      throw new DomainError(
        'SIGN_BULK_NOT_ACTIVE',
        409,
        'Only queued or processing bulk send batches have pending recipients to cancel',
      );
    }

    const recipients = await ctx.trx
      .selectFrom('ludy_sign.bulk_send_recipient')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('bulk_send_id', '=', batch.id)
      .orderBy('row_index', 'asc')
      .forUpdate()
      .execute();

    const queuedIds = recipients.filter((r) => r.status === 'queued').map((r) => r.id);
    if (queuedIds.length > 0) {
      await ctx.trx
        .updateTable('ludy_sign.bulk_send_recipient')
        .set({ status: 'cancelled', updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('bulk_send_id', '=', batch.id)
        .where('id', 'in', queuedIds)
        .execute();
    }

    const mergingCount = recipients.filter((r) => r.status === 'merging').length;
    const alreadyCancelled = recipients.filter((r) => r.status === 'cancelled').length;
    const totalCancelled = alreadyCancelled + queuedIds.length;
    const nextVersion = batch.version + 1;
    const cleanReason = input.reason ? sanitizeBulkSingleLineText(input.reason).slice(0, 300) || null : null;

    await ctx.trx
      .updateTable('ludy_sign.bulk_send')
      .set({
        status: 'cancelled',
        cancelled_at: ctx.now,
        cancelled_by: userId,
        cancelled_count: totalCancelled,
        finished_at: mergingCount === 0 ? ctx.now : batch.finished_at,
        version: nextVersion,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', batch.id)
      .execute();

    ctx.audit({
      bulkSendId: batch.id,
      cancelledCount: queuedIds.length,
      totalCancelled,
      remainingMergingCount: mergingCount,
      hasReason: Boolean(cleanReason),
    });

    return {
      bulkSendId: batch.id,
      status: 'cancelled' as const,
      cancelledCount: totalCancelled,
      remainingMergingCount: mergingCount,
      version: nextVersion,
    };
  },
});

const bulkSendRetryFailed = defineCommand({
  name: 'sign.bulk.retry_failed',
  input: zSignBulkRetryFailedInput,
  risk: 'R2',
  sideEffect: 'external',
  access: SIGN_WRITERS,
  target: (input) => ({ type: 'sign.bulk_send', id: input.bulkSendId }),
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'bulk_send', [
      'status',
      'failed_count',
      'finished_at',
      'version',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'bulk_send_recipient', ['status', 'error_code', 'updated_at']),
  ],
  handler: async (ctx, input) => {
    const userId = userIdOf(ctx);
    const batch = await ctx.trx
      .selectFrom('ludy_sign.bulk_send')
      .select([
        'id',
        'template_id',
        'template_version',
        'template_snapshot_json',
        'target_role_key',
        'status',
        'expires_at',
        'failed_count',
        'created_by',
        'version',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.bulkSendId)
      .forUpdate()
      .executeTakeFirst();
    if (!batch) {
      throw new DomainError('SIGN_BULK_NOT_FOUND', 404, 'Bulk send batch not found');
    }
    if (ctx.role !== 'owner' && ctx.role !== 'admin' && batch.created_by !== userId) {
      throw new DomainError(
        'SIGN_FORBIDDEN',
        403,
        'Only the batch creator, organization owner, or admin can retry failed recipients',
      );
    }
    if (batch.status !== 'partial_failure' && batch.status !== 'failed') {
      throw new DomainError('SIGN_BULK_NOT_RETRYABLE', 409, 'Only failed or partially failed batches can be retried');
    }
    if (batch.expires_at !== null && new Date(batch.expires_at).getTime() <= ctx.now.getTime()) {
      throw new DomainError('SIGN_ENVELOPE_EXPIRED', 409, 'Bulk send expiry timestamp has already passed');
    }

    await acquireOrgBulkCapacityLock(ctx, 0);
    await resolveBatchTemplateBundle(ctx, {
      template_id: batch.template_id,
      target_role_key: batch.target_role_key,
      template_version: batch.template_version,
      template_snapshot_json: batch.template_snapshot_json,
    });

    const allFailed = await ctx.trx
      .selectFrom('ludy_sign.bulk_send_recipient')
      .select(['id', 'attempts', 'recipient_name'])
      .where('org_id', '=', ctx.orgId)
      .where('bulk_send_id', '=', batch.id)
      .where('status', '=', 'failed')
      .orderBy('row_index', 'asc')
      .forUpdate()
      .execute();

    const requestedSet = input.recipientIds ? new Set(input.recipientIds) : null;
    const retryable = allFailed.filter(
      (r) =>
        r.attempts < SIGN_BULK_MAX_RETRY_ATTEMPTS &&
        r.recipient_name !== '[erased]' &&
        (requestedSet === null || requestedSet.has(r.id)),
    );

    if (retryable.length === 0) {
      throw new DomainError(
        'SIGN_BULK_NO_RETRYABLE_RECIPIENTS',
        409,
        'No failed recipients under the retry attempt limit are eligible for retry',
      );
    }

    const retryIds = retryable.map((r) => r.id);
    await ctx.trx
      .updateTable('ludy_sign.bulk_send_recipient')
      .set({
        status: 'queued',
        error_code: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('bulk_send_id', '=', batch.id)
      .where('id', 'in', retryIds)
      .execute();

    const remainingFailed = Math.max(0, allFailed.length - retryIds.length);
    const nextVersion = batch.version + 1;
    await ctx.trx
      .updateTable('ludy_sign.bulk_send')
      .set({
        status: 'processing',
        failed_count: remainingFailed,
        finished_at: null,
        version: nextVersion,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', batch.id)
      .execute();

    await ctx.emit('sign.bulk.queued', {
      bulkSendId: batch.id,
    });

    ctx.audit({
      bulkSendId: batch.id,
      retriedCount: retryIds.length,
      remainingFailed,
    });

    return {
      bulkSendId: batch.id,
      status: 'processing' as const,
      retriedCount: retryIds.length,
      version: nextVersion,
    };
  },
});

const bulkSendMintLink = defineCommand({
  name: 'sign.bulk.mint_link',
  input: zSignBulkMintLinkInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: SIGN_WRITERS,
  // Returns a single-use plaintext signing token; disallow idempotency replay storage so plaintext tokens never persist.
  noIdempotency: true,
  target: (input) => ({ type: 'sign.bulk_send', id: input.bulkSendId }),
  writes: [SIGNING_TOKEN_WRITE, SIGNING_OTP_INVALIDATE_WRITE, SIGNING_EVENT_WRITE],
  handler: async (ctx, input) => {
    const userId = userIdOf(ctx);
    const batch = await ctx.trx
      .selectFrom('ludy_sign.bulk_send')
      .select(['id', 'delivery_mode', 'target_role_key', 'created_by'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.bulkSendId)
      .forShare()
      .executeTakeFirst();
    if (!batch) {
      throw new DomainError('SIGN_BULK_NOT_FOUND', 404, 'Bulk send batch not found');
    }
    if (ctx.role !== 'owner' && ctx.role !== 'admin' && batch.created_by !== userId) {
      throw new DomainError(
        'SIGN_FORBIDDEN',
        403,
        'Only the batch creator, organization owner, or admin can mint signing links',
      );
    }
    if (batch.delivery_mode !== 'link') {
      throw new DomainError('SIGN_BULK_NOT_LINK_MODE', 409, 'Signing links can only be minted for link-mode bulk sends');
    }

    const recipient = await ctx.trx
      .selectFrom('ludy_sign.bulk_send_recipient')
      .select(['id', 'status', 'envelope_id'])
      .where('org_id', '=', ctx.orgId)
      .where('bulk_send_id', '=', batch.id)
      .where('id', '=', input.recipientId)
      .forUpdate()
      .executeTakeFirst();
    if (!recipient) {
      throw new DomainError('SIGN_BULK_RECIPIENT_NOT_FOUND', 404, 'Bulk send recipient not found');
    }
    if (recipient.status !== 'sent' || !recipient.envelope_id) {
      throw new DomainError('SIGN_BULK_RECIPIENT_NOT_SENT', 409, 'Signing link is only available after the envelope is sent');
    }

    const env = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select(['id', 'status', 'expires_at', 'source_sha256'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', recipient.envelope_id)
      .forUpdate()
      .executeTakeFirst();
    if (!env) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    }
    if (env.status !== 'sent' && env.status !== 'in_progress') {
      throw new DomainError('SIGN_ENVELOPE_NOT_ACTIVE', 409, 'Signing links can only be minted while envelope is active');
    }
    if (env.expires_at !== null && new Date(env.expires_at).getTime() <= ctx.now.getTime()) {
      throw new DomainError('SIGN_ENVELOPE_EXPIRED', 409, 'Envelope has expired');
    }

    const signer = await ctx.trx
      .selectFrom('ludy_sign.signer')
      .select(['id', 'status', 'user_id'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .where('role_key', '=', batch.target_role_key)
      .where('user_id', 'is', null)
      .forUpdate()
      .executeTakeFirst();
    if (!signer) {
      throw new DomainError('SIGN_SIGNER_NOT_FOUND', 404, 'Target signer not found on envelope');
    }
    if (signer.status !== 'pending' && signer.status !== 'viewed') {
      throw new DomainError('SIGN_SIGNER_NOT_DUE', 409, 'Signer is not currently awaiting signature');
    }

    const requestedExpiry = new Date(ctx.now.getTime() + input.expiresInHours * 3_600_000);
    const expiresAt =
      env.expires_at && new Date(env.expires_at).getTime() < requestedExpiry.getTime()
        ? new Date(env.expires_at)
        : requestedExpiry;

    const rawToken = generateRawSigningToken();
    const tokenHash = hashSigningToken(rawToken);
    const { rows: minted } = await sql<{ id: string }>`
      SELECT ludy_sign.mint_signing_token(
        ${env.id}::uuid,
        ${signer.id}::uuid,
        ${tokenHash},
        ${expiresAt}::timestamptz
      ) AS id
    `.execute(ctx.trx);
    const tokenId = minted[0]?.id;
    if (!tokenId) throw new Error('mint_signing_token returned no id');

    await appendSigningEvent(ctx.trx, {
      orgId: ctx.orgId,
      envelopeId: env.id,
      signerId: signer.id,
      eventType: 'link_created',
      actorType: 'user',
      actorId: userId,
      actorLabel: actorLabelOfCtx(ctx),
      documentSha256: env.source_sha256,
      payloadJson: {
        tokenId,
        expiresAt: expiresAt.toISOString(),
        bulkSendId: batch.id,
      },
      occurredAt: ctx.now,
    });

    ctx.audit({
      bulkSendId: batch.id,
      recipientId: recipient.id,
      envelopeId: env.id,
      signerId: signer.id,
      tokenId,
    });

    return {
      bulkSendId: batch.id,
      recipientId: recipient.id,
      envelopeId: env.id,
      signerId: signer.id,
      tokenId,
      token: rawToken,
      expiresAt: expiresAt.toISOString(),
    };
  },
});

const bulkSendProcessRecipient = defineCommand({
  name: 'sign.bulk.process_recipient',
  input: z.strictObject({
    bulkSendId: zId,
    recipientId: zId,
  }),
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  target: (input) => ({ type: 'sign.bulk_send', id: input.bulkSendId }),
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'bulk_send', [
      'status',
      'started_at',
      'finished_at',
      'sent_count',
      'failed_count',
      'cancelled_count',
      'version',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'bulk_send_recipient', [
      'status',
      'envelope_id',
      'error_code',
      'attempts',
      'processed_at',
      'merge_values_json',
      'updated_at',
    ]),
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
      'bulk_send_id',
      'source_file_id',
      'source_storage_key',
      'source_generation',
      'source_sha256',
      'inspect_status',
      'share_summary_with_signers',
      'shared_summary_json',
      'pending_merge_values_json',
      'auto_remind_before_expiry',
      'auto_remind_cadence_enabled',
      'reminder_first_days',
      'reminder_repeat_days',
      'reminder_max_count',
      'reminder_custom_note',
      'expires_at',
      'sent_at',
      'version',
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
      'field_key',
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
      'condition_json',
      'formula_json',
      'validation_json',
      'created_at',
      'updated_at',
    ]),
    ENVELOPE_DEPOSIT_FREEZE_WRITE,
    SIGNING_EVENT_WRITE,
    SIGNING_TOKEN_WRITE,
    SIGNING_OTP_INVALIDATE_WRITE,
    MAIL_MESSAGE_WRITE,
    WEBHOOK_DELIVERY_ENQUEUE_WRITE,
  ],
  handler: async (ctx, input) => {
    assertSystemCommand(ctx);
    const batch = await ctx.trx
      .selectFrom('ludy_sign.bulk_send')
      .select([
        'id',
        'template_id',
        'template_version',
        'template_snapshot_json',
        'title',
        'subject',
        'message',
        'target_role_key',
        'delivery_mode',
        'require_email_otp',
        'allow_delegation',
        'expires_at',
        'status',
        'recipient_count',
        'created_by',
        'started_at',
        'finished_at',
        'version',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.bulkSendId)
      .forUpdate()
      .executeTakeFirst();
    if (!batch) {
      throw new DomainError('SIGN_BULK_NOT_FOUND', 404, 'Bulk send batch not found');
    }

    const recipient = await ctx.trx
      .selectFrom('ludy_sign.bulk_send_recipient')
      .select([
        'id',
        'row_index',
        'recipient_name',
        'recipient_email',
        'recipient_phone',
        'merge_values_json',
        'envelope_id',
        'status',
        'attempts',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('bulk_send_id', '=', batch.id)
      .where('id', '=', input.recipientId)
      .forUpdate()
      .executeTakeFirst();
    if (!recipient) {
      throw new DomainError('SIGN_BULK_RECIPIENT_NOT_FOUND', 404, 'Bulk send recipient not found');
    }

    if (recipient.status !== 'queued') {
      return {
        bulkSendId: batch.id,
        recipientId: recipient.id,
        status: recipient.status,
        envelopeId: recipient.envelope_id,
        alreadyHandled: true,
      };
    }

    if (batch.started_at === null) {
      await ctx.trx
        .updateTable('ludy_sign.bulk_send')
        .set({ started_at: ctx.now, status: batch.status === 'queued' ? 'processing' : batch.status, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', batch.id)
        .execute();
    }

    if (batch.status === 'cancelled') {
      await ctx.trx
        .updateTable('ludy_sign.bulk_send_recipient')
        .set({ status: 'cancelled', processed_at: ctx.now, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', recipient.id)
        .execute();
      await recomputeBulkBatchState(ctx, batch);
      ctx.audit({ bulkSendId: batch.id, recipientId: recipient.id, status: 'cancelled' });
      return { bulkSendId: batch.id, recipientId: recipient.id, status: 'cancelled' as const, envelopeId: null };
    }

    if (
      recipient.recipient_name === '[erased]' ||
      (batch.delivery_mode === 'email' && !recipient.recipient_email)
    ) {
      await ctx.trx
        .updateTable('ludy_sign.bulk_send_recipient')
        .set({
          status: 'failed',
          error_code: 'SIGN_RECIPIENT_ERASED',
          attempts: Math.min(10, recipient.attempts + 1),
          processed_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', recipient.id)
        .execute();
      await recomputeBulkBatchState(ctx, batch);
      ctx.audit({ bulkSendId: batch.id, recipientId: recipient.id, status: 'failed', errorCode: 'SIGN_RECIPIENT_ERASED' });
      return {
        bulkSendId: batch.id,
        recipientId: recipient.id,
        status: 'failed' as const,
        envelopeId: null,
        errorCode: 'SIGN_RECIPIENT_ERASED',
      };
    }

    if (batch.expires_at !== null && new Date(batch.expires_at).getTime() <= ctx.now.getTime()) {
      await ctx.trx
        .updateTable('ludy_sign.bulk_send_recipient')
        .set({
          status: 'failed',
          error_code: 'SIGN_ENVELOPE_EXPIRED',
          attempts: Math.min(10, recipient.attempts + 1),
          processed_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', recipient.id)
        .execute();
      await recomputeBulkBatchState(ctx, batch);
      ctx.audit({ bulkSendId: batch.id, recipientId: recipient.id, status: 'failed', errorCode: 'SIGN_ENVELOPE_EXPIRED' });
      return {
        bulkSendId: batch.id,
        recipientId: recipient.id,
        status: 'failed' as const,
        envelopeId: null,
        errorCode: 'SIGN_ENVELOPE_EXPIRED',
      };
    }

    const bundle = await resolveBatchTemplateBundle(ctx, {
      template_id: batch.template_id,
      target_role_key: batch.target_role_key,
      template_version: batch.template_version,
      template_snapshot_json: batch.template_snapshot_json,
    });
    const rawMergeObj =
      recipient.merge_values_json &&
      typeof recipient.merge_values_json === 'object' &&
      !Array.isArray(recipient.merge_values_json)
        ? (recipient.merge_values_json as Record<string, string>)
        : undefined;
    const cleanMerge = validateAndSanitizeMergeValues(rawMergeObj, bundle);
    const anyNeedsDocxMerge = bundle.docs.some((d) => d.needsDocxMerge);

    const inheritedSummary = parseSharedSummary(bundle.template.shared_summary_json, bundle.template.page_count);
    const inheritedShareFlag = Boolean(bundle.template.share_summary_with_signers && inheritedSummary !== null);
    const firstDoc = bundle.docs[0]!;
    const rawSnap =
      batch.template_snapshot_json &&
      typeof batch.template_snapshot_json === 'object' &&
      !Array.isArray(batch.template_snapshot_json)
        ? (batch.template_snapshot_json as { reminderDefaults?: Partial<OrgReminderDefaults> })
        : null;
    const snapDefaults = rawSnap?.reminderDefaults;
    const fallbackDefaults = snapDefaults === undefined ? await readOrgReminderDefaults(ctx.trx, ctx.orgId) : null;
    const reminderCadence: EnvelopeReminderCadenceDefaults =
      fallbackDefaults !== null
        ? envelopeCadenceColumnsOf(fallbackDefaults)
        : snapDefaults?.auto_remind_cadence_enabled
          ? {
              auto_remind_cadence_enabled: true,
              reminder_first_days: snapDefaults.reminder_first_days ?? 3,
              reminder_repeat_days: snapDefaults.reminder_repeat_days ?? 3,
              reminder_max_count: snapDefaults.reminder_max_count ?? 3,
              reminder_custom_note: snapDefaults.reminder_custom_note ?? null,
            }
          : {
              auto_remind_cadence_enabled: false,
              reminder_first_days: 3,
              reminder_repeat_days: 3,
              reminder_max_count: 3,
              reminder_custom_note: null,
            };
    const autoRemindBeforeExpiry =
      fallbackDefaults !== null
        ? fallbackDefaults.auto_remind_before_expiry_default
        : (snapDefaults?.auto_remind_before_expiry_default ?? true);

    const env = await insertEnvelopeGuardingProjectAcceptance('standalone', () =>
      ctx.trx
        .insertInto('ludy_sign.envelope')
        .values({
          org_id: ctx.orgId,
          title: batch.title,
          subject: batch.subject,
          message: batch.message,
          status: 'draft',
          routing_mode: bundle.template.routing_mode,
          allow_delegation: batch.allow_delegation,
          source_kind: 'standalone',
          source_id: null,
          bulk_send_id: batch.id,
          source_file_id: firstDoc.fileId,
          source_storage_key: firstDoc.storageKey,
          source_generation: firstDoc.generation,
          source_sha256: firstDoc.sourceSha256,
          inspect_status: 'pending',
          share_summary_with_signers: inheritedShareFlag,
          shared_summary_json: inheritedSummary ? JSON.stringify(inheritedSummary) : null,
          pending_merge_values_json: anyNeedsDocxMerge ? JSON.stringify(cleanMerge ?? {}) : null,
          auto_remind_before_expiry: autoRemindBeforeExpiry,
          ...reminderCadence,
          expires_at: batch.expires_at,
          created_by: batch.created_by,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returningAll()
        .executeTakeFirstOrThrow(),
    );

    const insertedEnvDocs = await ctx.trx
      .insertInto('ludy_sign.envelope_document')
      .values(
        bundle.docs.map((d) => ({
          org_id: ctx.orgId,
          envelope_id: env.id,
          doc_index: d.docIndex,
          title: bundle.docs.length === 1 ? batch.title : d.title,
          file_id: d.fileId,
          storage_key: d.storageKey,
          generation: d.generation,
          source_sha256: d.sourceSha256,
          inspect_status: 'pending' as const,
          created_at: ctx.now,
          updated_at: ctx.now,
        })),
      )
      .returning(['id', 'doc_index'])
      .execute();

    const envDocByIndex = new Map(insertedEnvDocs.map((ed) => [ed.doc_index, ed.id]));
    const pendingDocxMergeDocs = bundle.docs
      .filter((d) => d.needsDocxMerge)
      .flatMap((d) => {
        const documentId = envDocByIndex.get(d.docIndex);
        if (!documentId) return [];
        return [
          {
            documentId,
            docIndex: d.docIndex,
            sourceDocxFileId: d.sourceDocxFileId!,
            sourceDocxStorageKey: d.sourceDocxStorageKey!,
            sourceDocxGeneration: d.sourceDocxGeneration!,
            sourceDocxSha256: d.sourceDocxSha256!,
          },
        ];
      });

    await appendSigningEvent(ctx.trx, {
      orgId: ctx.orgId,
      envelopeId: env.id,
      eventType: 'envelope_created',
      actorType: 'system',
      actorId: null,
      actorLabel: actorLabelOfCtx(ctx),
      documentSha256: env.source_sha256,
      payloadJson: {
        routingMode: env.routing_mode,
        sourceKind: 'standalone',
        templateId: bundle.template.id,
        bulkSendId: batch.id,
        bulkRowIndex: recipient.row_index,
        documentCount: bundle.docs.length,
        preMergeDetectedTagsByDoc: Object.fromEntries(bundle.docs.map((d) => [String(d.docIndex), d.detectedTags])),
        ...(bundle.docs.length === 1 ? { preMergeDetectedTags: bundle.docs[0]!.detectedTags } : {}),
        ...(anyNeedsDocxMerge
          ? {
              pendingDocxMerge: true,
              pendingDocxMergeDocIds: pendingDocxMergeDocs.map((d) => d.documentId),
              pendingDocxMergeDocs,
            }
          : {}),
      },
      occurredAt: ctx.now,
    });

    const signerRoles = [
      {
        templateRoleId: bundle.targetRole.id,
        roleKey: bundle.targetRole.role_key,
        routingOrder: bundle.targetRole.routing_order,
        signerRole: bundle.targetRole.signer_role,
        roleLabel: bundle.targetRole.role_label,
        name: recipient.recipient_name,
        email: recipient.recipient_email,
        phone: recipient.recipient_phone,
        deliveryMode: batch.delivery_mode,
        requireEmailOtp: batch.require_email_otp,
        userId: null as string | null,
      },
      ...bundle.fixedRoles.map((r) => ({
        templateRoleId: r.id,
        roleKey: r.role_key,
        routingOrder: r.routing_order,
        signerRole: r.signer_role,
        roleLabel: r.role_label,
        name: r.name,
        email: r.email,
        phone: null as string | null,
        deliveryMode: r.delivery_mode,
        requireEmailOtp: r.require_email_otp,
        userId: r.fixed_user_id as string | null,
      })),
    ];

    const signerByTemplateRoleId = new Map<
      string,
      {
        id: string;
        routing_order: number;
        signer_role: string;
        role_label: string;
        email: string | null;
        delivery_mode: string;
        user_id: string | null;
        created_at: Date;
      }
    >();
    let insertedSigners: Array<{
      id: string;
      routing_order: number;
      signer_role: string;
      role_label: string;
      email: string | null;
      delivery_mode: string;
      user_id: string | null;
      created_at: Date;
    }> = [];
    try {
      insertedSigners = await ctx.trx
        .insertInto('ludy_sign.signer')
        .values(
          signerRoles.map((r) => ({
            org_id: ctx.orgId,
            envelope_id: env.id,
            role_key: r.roleKey,
            routing_order: r.routingOrder,
            signer_role: r.signerRole,
            role_label: r.roleLabel,
            name: r.name,
            email: r.email,
            phone: r.phone,
            delivery_mode: r.deliveryMode,
            require_email_otp: r.requireEmailOtp,
            user_id: r.userId,
            status: 'waiting' as const,
            created_at: ctx.now,
            updated_at: ctx.now,
          })),
        )
        .returning(['id', 'routing_order', 'signer_role', 'role_label', 'email', 'delivery_mode', 'user_id', 'created_at'])
        .execute();
    } catch (err) {
      rethrowSignInvalidSigner(err);
    }

    signerRoles.forEach((r, idx) => {
      const s = insertedSigners[idx];
      if (s) signerByTemplateRoleId.set(r.templateRoleId, s);
    });

    const doc1EnvDocId = envDocByIndex.get(1) ?? null;
    const fieldInsertValues = bundle.fields.flatMap((f) => {
      const signer = signerByTemplateRoleId.get(f.template_role_id);
      if (!signer) return [];
      const instOptions = parseFieldOptions(f.options_json);
      const instCondition = parseFieldCondition(f.condition_json);
      const instFormula = parseFieldFormula(f.formula_json);
      const instValidation = parseFieldValidation(f.validation_json);
      const targetEnvDocId = envDocByIndex.get(f.doc_index ?? 1) ?? doc1EnvDocId;
      return [
        {
          org_id: ctx.orgId,
          envelope_id: env.id,
          document_id: targetEnvDocId,
          signer_id: signer.id,
          field_key: f.field_key ?? null,
          field_type: f.field_type,
          page_number: f.page_number,
          x_norm: formatSignMicroNorm(toSignMicroNorm(Number(f.x_norm))),
          y_norm: formatSignMicroNorm(toSignMicroNorm(Number(f.y_norm))),
          w_norm: formatSignMicroNorm(toSignMicroNorm(Number(f.w_norm))),
          h_norm: formatSignMicroNorm(toSignMicroNorm(Number(f.h_norm))),
          label: f.label,
          required: f.required,
          proposed_by_ai: false,
          font_size_pt: f.font_size_pt,
          options_json: instOptions ? JSON.stringify(instOptions) : null,
          condition_json: instCondition ? JSON.stringify(instCondition) : null,
          formula_json: instFormula ? JSON.stringify(instFormula) : null,
          validation_json: serializeFieldValidation(f.field_type, instValidation),
          created_at: ctx.now,
          updated_at: ctx.now,
        },
      ];
    });

    const insertedFields =
      fieldInsertValues.length > 0
        ? await ctx.trx
            .insertInto('ludy_sign.field')
            .values(fieldInsertValues)
            .returning(['id', 'document_id', 'signer_id', 'field_key', 'field_type', 'page_number', 'condition_json', 'formula_json'])
            .execute()
        : [];

    for (const d of bundle.docs) {
      if (d.needsDocxMerge) continue;
      const envDocId = envDocByIndex.get(d.docIndex);
      if (d.tdId && envDocId) {
        await sql`SELECT ludy_sign.template_inherit_inspect_document(${d.tdId}::uuid, ${envDocId}::uuid)`.execute(ctx.trx);
      } else if (bundle.docs.length === 1) {
        await sql`SELECT ludy_sign.template_inherit_inspect(${bundle.template.id}::uuid, ${env.id}::uuid)`.execute(ctx.trx);
      }
    }

    const syncedEnv = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select(['inspect_status', 'page_count', 'version'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', env.id)
      .executeTakeFirstOrThrow();

    const nextAttempts = Math.min(10, recipient.attempts + 1);

    if (anyNeedsDocxMerge) {
      for (const d of bundle.docs) {
        const envDocId = envDocByIndex.get(d.docIndex);
        if (d.needsDocxMerge) {
          await ctx.emit('sign.docx_merge.queued', {
            envelopeId: env.id,
            templateId: bundle.template.id,
            ...(envDocId ? { documentId: envDocId, docIndex: d.docIndex } : {}),
            sourceDocxFileId: d.sourceDocxFileId!,
            sourceDocxStorageKey: d.sourceDocxStorageKey!,
            sourceDocxGeneration: d.sourceDocxGeneration!,
            sourceDocxSha256: d.sourceDocxSha256!,
            createdBy: batch.created_by,
          });
        } else if (d.pageCount !== null) {
          await ctx.emit('sign.vault.page_index_queued', {
            envelopeId: env.id,
            ...(envDocId ? { documentId: envDocId } : {}),
            docIndex: d.docIndex,
          });
        }
      }

      await ctx.trx
        .updateTable('ludy_sign.bulk_send_recipient')
        .set({
          status: 'merging',
          envelope_id: env.id,
          error_code: null,
          attempts: nextAttempts,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', recipient.id)
        .execute();

      await recomputeBulkBatchState(ctx, batch);
      ctx.audit({
        bulkSendId: batch.id,
        recipientId: recipient.id,
        envelopeId: env.id,
        status: 'merging',
      });
      return {
        bulkSendId: batch.id,
        recipientId: recipient.id,
        status: 'merging' as const,
        envelopeId: env.id,
      };
    }

    for (const d of bundle.docs) {
      const envDocId = envDocByIndex.get(d.docIndex);
      if (d.pageCount !== null) {
        await ctx.emit('sign.vault.page_index_queued', {
          envelopeId: env.id,
          ...(envDocId ? { documentId: envDocId } : {}),
          docIndex: d.docIndex,
        });
      }
    }

    await sendDraftEnvelope(ctx, {
      envelope: {
        id: env.id,
        title: env.title,
        subject: env.subject,
        source_kind: 'standalone',
        created_by: batch.created_by,
        routing_mode: env.routing_mode,
        inspect_status: syncedEnv.inspect_status,
        page_count: syncedEnv.page_count,
        expires_at: env.expires_at,
        source_sha256: env.source_sha256,
        version: syncedEnv.version,
      },
      signers: Array.from(signerByTemplateRoleId.values()),
      fields: insertedFields,
      userId: batch.created_by,
      actorType: 'system',
      actorId: null,
      skipLinkTokenMint: batch.delivery_mode === 'link',
      extraEventPayload: {
        bulkSendId: batch.id,
        bulkRowIndex: recipient.row_index,
        templateId: bundle.template.id,
      },
    });

    await ctx.trx
      .updateTable('ludy_sign.bulk_send_recipient')
      .set({
        status: 'sent',
        envelope_id: env.id,
        error_code: null,
        attempts: nextAttempts,
        processed_at: ctx.now,
        merge_values_json: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', recipient.id)
      .execute();

    await recomputeBulkBatchState(ctx, batch);
    ctx.audit({
      bulkSendId: batch.id,
      recipientId: recipient.id,
      envelopeId: env.id,
      status: 'sent',
    });

    return {
      bulkSendId: batch.id,
      recipientId: recipient.id,
      status: 'sent' as const,
      envelopeId: env.id,
    };
  },
});

async function voidBulkDraftEnvelopeInTrx(
  ctx: CommandContext,
  opts: {
    envelope: { id: string; status: string; source_sha256: string; version: number };
    batchId: string;
    reason: string;
  },
): Promise<void> {
  if (opts.envelope.status !== 'draft') return;
  await ctx.trx
    .updateTable('ludy_sign.envelope')
    .set({
      status: 'voided',
      voided_at: ctx.now,
      voided_by: null,
      void_reason: opts.reason,
      pending_merge_values_json: null,
      version: opts.envelope.version + 1,
      updated_at: ctx.now,
    })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', opts.envelope.id)
    .execute();
  await ctx.trx
    .updateTable('ludy_sign.signer')
    .set({ status: 'voided', updated_at: ctx.now })
    .where('org_id', '=', ctx.orgId)
    .where('envelope_id', '=', opts.envelope.id)
    .where('status', 'in', ['waiting', 'pending', 'viewed'])
    .execute();
  await appendSigningEvent(ctx.trx, {
    orgId: ctx.orgId,
    envelopeId: opts.envelope.id,
    eventType: 'envelope_voided',
    actorType: 'system',
    actorLabel: actorLabelOfCtx(ctx),
    documentSha256: opts.envelope.source_sha256,
    payloadJson: { bulkSendId: opts.batchId, reason: opts.reason },
    occurredAt: ctx.now,
  });
}

const bulkSendSendMergedRecipient = defineCommand({
  name: 'sign.bulk.send_merged_recipient',
  input: z.strictObject({
    bulkSendId: zId,
    envelopeId: zId,
    outcome: z.enum(['passed', 'failed']),
  }),
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  target: (input) => ({ type: 'sign.bulk_send', id: input.bulkSendId }),
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'bulk_send', [
      'status',
      'finished_at',
      'sent_count',
      'failed_count',
      'cancelled_count',
      'version',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'bulk_send_recipient', [
      'status',
      'error_code',
      'processed_at',
      'merge_values_json',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope', [
      'status',
      'sent_at',
      'expired_at',
      'voided_at',
      'voided_by',
      'void_reason',
      'pending_merge_values_json',
      'version',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'signer', ['status', 'updated_at']),
    ENVELOPE_DEPOSIT_FREEZE_WRITE,
    SIGNING_EVENT_WRITE,
    SIGNING_TOKEN_WRITE,
    SIGNING_OTP_INVALIDATE_WRITE,
    MAIL_MESSAGE_WRITE,
    WEBHOOK_DELIVERY_ENQUEUE_WRITE,
  ],
  handler: async (ctx, input) => {
    assertSystemCommand(ctx);
    const batch = await ctx.trx
      .selectFrom('ludy_sign.bulk_send')
      .select([
        'id',
        'template_id',
        'delivery_mode',
        'status',
        'recipient_count',
        'created_by',
        'finished_at',
        'version',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.bulkSendId)
      .forUpdate()
      .executeTakeFirst();
    if (!batch) {
      throw new DomainError('SIGN_BULK_NOT_FOUND', 404, 'Bulk send batch not found');
    }

    const recipient = await ctx.trx
      .selectFrom('ludy_sign.bulk_send_recipient')
      .select(['id', 'row_index', 'recipient_name', 'recipient_email', 'status', 'envelope_id'])
      .where('org_id', '=', ctx.orgId)
      .where('bulk_send_id', '=', batch.id)
      .where('envelope_id', '=', input.envelopeId)
      .forUpdate()
      .executeTakeFirst();
    if (!recipient) {
      return { bulkSendId: batch.id, envelopeId: input.envelopeId, status: 'missing' as const, alreadyHandled: true };
    }
    if (recipient.status !== 'merging') {
      return {
        bulkSendId: batch.id,
        recipientId: recipient.id,
        envelopeId: input.envelopeId,
        status: recipient.status,
        alreadyHandled: true,
      };
    }

    const env = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select([
        'id',
        'title',
        'subject',
        'status',
        'source_kind',
        'routing_mode',
        'inspect_status',
        'page_count',
        'expires_at',
        'source_sha256',
        'created_by',
        'version',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .forUpdate()
      .executeTakeFirst();
    if (!env) {
      await ctx.trx
        .updateTable('ludy_sign.bulk_send_recipient')
        .set({
          status: 'failed',
          error_code: 'SIGN_DOCX_MERGE_FAILED',
          processed_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', recipient.id)
        .execute();
      await recomputeBulkBatchState(ctx, batch);
      return { bulkSendId: batch.id, recipientId: recipient.id, status: 'failed' as const };
    }

    if (batch.status === 'cancelled') {
      if (env.status === 'draft') {
        await ctx.trx
          .updateTable('ludy_sign.envelope')
          .set({
            status: 'voided',
            voided_at: ctx.now,
            voided_by: null,
            void_reason: 'bulk_send_cancelled',
            pending_merge_values_json: null,
            version: env.version + 1,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', env.id)
          .execute();
        await ctx.trx
          .updateTable('ludy_sign.signer')
          .set({ status: 'voided', updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('envelope_id', '=', env.id)
          .where('status', 'in', ['waiting', 'pending', 'viewed'])
          .execute();
        await appendSigningEvent(ctx.trx, {
          orgId: ctx.orgId,
          envelopeId: env.id,
          eventType: 'envelope_voided',
          actorType: 'system',
          actorLabel: actorLabelOfCtx(ctx),
          documentSha256: env.source_sha256,
          payloadJson: { bulkSendId: batch.id, reason: 'bulk_send_cancelled' },
          occurredAt: ctx.now,
        });
      }
      await ctx.trx
        .updateTable('ludy_sign.bulk_send_recipient')
        .set({
          status: 'cancelled',
          merge_values_json: null,
          processed_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', recipient.id)
        .execute();
      await recomputeBulkBatchState(ctx, batch);
      ctx.audit({ bulkSendId: batch.id, recipientId: recipient.id, envelopeId: env.id, status: 'cancelled' });
      return { bulkSendId: batch.id, recipientId: recipient.id, envelopeId: env.id, status: 'cancelled' as const };
    }

    const envDocs = await ctx.trx
      .selectFrom('ludy_sign.envelope_document')
      .select(['id', 'inspect_status'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .execute();

    if (
      input.outcome === 'failed' ||
      env.status !== 'draft' ||
      env.inspect_status !== 'passed' ||
      envDocs.some((d) => d.inspect_status !== 'passed')
    ) {
      await voidBulkDraftEnvelopeInTrx(ctx, {
        envelope: env,
        batchId: batch.id,
        reason: 'docx_merge_failed',
      });
      await ctx.trx
        .updateTable('ludy_sign.bulk_send_recipient')
        .set({
          status: 'failed',
          error_code: 'SIGN_DOCX_MERGE_FAILED',
          processed_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', recipient.id)
        .execute();
      await recomputeBulkBatchState(ctx, batch);
      ctx.audit({
        bulkSendId: batch.id,
        recipientId: recipient.id,
        envelopeId: env.id,
        status: 'failed',
        errorCode: 'SIGN_DOCX_MERGE_FAILED',
      });
      return {
        bulkSendId: batch.id,
        recipientId: recipient.id,
        envelopeId: env.id,
        status: 'failed' as const,
        errorCode: 'SIGN_DOCX_MERGE_FAILED',
      };
    }

    if (
      recipient.recipient_name === '[erased]' ||
      (batch.delivery_mode === 'email' && !recipient.recipient_email)
    ) {
      await voidBulkDraftEnvelopeInTrx(ctx, {
        envelope: env,
        batchId: batch.id,
        reason: 'recipient_erased',
      });
      await ctx.trx
        .updateTable('ludy_sign.bulk_send_recipient')
        .set({
          status: 'failed',
          error_code: 'SIGN_RECIPIENT_ERASED',
          processed_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', recipient.id)
        .execute();
      await recomputeBulkBatchState(ctx, batch);
      return {
        bulkSendId: batch.id,
        recipientId: recipient.id,
        envelopeId: env.id,
        status: 'failed' as const,
        errorCode: 'SIGN_RECIPIENT_ERASED',
      };
    }

    if (env.expires_at !== null && new Date(env.expires_at).getTime() <= ctx.now.getTime()) {
      await expireEnvelopeInTrx(ctx, {
        envelopeId: env.id,
        nextVersion: env.version + 1,
        sourceSha256: env.source_sha256,
        actorLabel: 'system:sign-bulk',
        eventPayload: { bulkSendId: batch.id, reason: 'expired_during_docx_merge' },
      });
      await ctx.trx
        .updateTable('ludy_sign.bulk_send_recipient')
        .set({
          status: 'failed',
          error_code: 'SIGN_ENVELOPE_EXPIRED',
          processed_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', recipient.id)
        .execute();
      await recomputeBulkBatchState(ctx, batch);
      return {
        bulkSendId: batch.id,
        recipientId: recipient.id,
        envelopeId: env.id,
        status: 'failed' as const,
        errorCode: 'SIGN_ENVELOPE_EXPIRED',
      };
    }

    const signers = await ctx.trx
      .selectFrom('ludy_sign.signer')
      .select(['id', 'routing_order', 'signer_role', 'role_label', 'email', 'delivery_mode', 'user_id', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .orderBy('routing_order', 'asc')
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .forUpdate()
      .execute();

    const fields = await ctx.trx
      .selectFrom('ludy_sign.field')
      .select(['id', 'document_id', 'signer_id', 'field_key', 'field_type', 'page_number', 'condition_json', 'formula_json'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .orderBy('page_number', 'asc')
      .orderBy('id', 'asc')
      .execute();

    await sendDraftEnvelope(ctx, {
      envelope: env,
      signers,
      fields,
      userId: batch.created_by,
      actorType: 'system',
      actorId: null,
      skipLinkTokenMint: batch.delivery_mode === 'link',
      extraEventPayload: {
        bulkSendId: batch.id,
        bulkRowIndex: recipient.row_index,
        templateId: batch.template_id,
      },
    });

    await ctx.trx
      .updateTable('ludy_sign.bulk_send_recipient')
      .set({
        status: 'sent',
        error_code: null,
        merge_values_json: null,
        processed_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', recipient.id)
      .execute();

    await recomputeBulkBatchState(ctx, batch);
    ctx.audit({
      bulkSendId: batch.id,
      recipientId: recipient.id,
      envelopeId: env.id,
      status: 'sent',
    });
    return {
      bulkSendId: batch.id,
      recipientId: recipient.id,
      envelopeId: env.id,
      status: 'sent' as const,
    };
  },
});

const bulkSendMarkRecipientFailed = defineCommand({
  name: 'sign.bulk.mark_recipient_failed',
  input: zSignBulkMarkRecipientFailedInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'sign.bulk_send', id: input.bulkSendId }),
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'bulk_send', [
      'status',
      'started_at',
      'finished_at',
      'sent_count',
      'failed_count',
      'cancelled_count',
      'version',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'bulk_send_recipient', [
      'status',
      'error_code',
      'attempts',
      'processed_at',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope', [
      'status',
      'voided_at',
      'voided_by',
      'void_reason',
      'pending_merge_values_json',
      'version',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'signer', ['status', 'updated_at']),
    SIGNING_EVENT_WRITE,
  ],
  handler: async (ctx, input) => {
    assertSystemCommand(ctx);
    const batch = await ctx.trx
      .selectFrom('ludy_sign.bulk_send')
      .select(['id', 'status', 'recipient_count', 'started_at', 'finished_at', 'version'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.bulkSendId)
      .forUpdate()
      .executeTakeFirst();
    if (!batch) {
      throw new DomainError('SIGN_BULK_NOT_FOUND', 404, 'Bulk send batch not found');
    }

    const recipient = await ctx.trx
      .selectFrom('ludy_sign.bulk_send_recipient')
      .select(['id', 'status', 'attempts', 'envelope_id'])
      .where('org_id', '=', ctx.orgId)
      .where('bulk_send_id', '=', batch.id)
      .where('id', '=', input.recipientId)
      .forUpdate()
      .executeTakeFirst();
    if (!recipient) {
      throw new DomainError('SIGN_BULK_RECIPIENT_NOT_FOUND', 404, 'Bulk send recipient not found');
    }

    if (recipient.status === 'sent' || recipient.status === 'cancelled') {
      return { bulkSendId: batch.id, recipientId: recipient.id, status: recipient.status, alreadyHandled: true };
    }
    if (input.expectedEnvelopeId !== undefined && recipient.envelope_id !== input.expectedEnvelopeId) {
      return {
        bulkSendId: batch.id,
        recipientId: recipient.id,
        status: recipient.status,
        alreadyHandled: true,
      } as const;
    }

    if (recipient.envelope_id !== null) {
      const draftEnv = await ctx.trx
        .selectFrom('ludy_sign.envelope')
        .select(['id', 'status', 'source_sha256', 'version'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', recipient.envelope_id)
        .forUpdate()
        .executeTakeFirst();
      if (draftEnv) {
        await voidBulkDraftEnvelopeInTrx(ctx, {
          envelope: draftEnv,
          batchId: batch.id,
          reason: 'bulk_send_failed',
        });
      }
    }

    if (batch.started_at === null) {
      await ctx.trx
        .updateTable('ludy_sign.bulk_send')
        .set({ started_at: ctx.now, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', batch.id)
        .execute();
    }

    const closedCode = mapClosedBulkErrorCode(input.errorCode);
    await ctx.trx
      .updateTable('ludy_sign.bulk_send_recipient')
      .set({
        status: 'failed',
        error_code: closedCode,
        attempts: Math.min(10, recipient.attempts + (recipient.status === 'queued' ? 1 : 0)),
        processed_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', recipient.id)
      .execute();

    const updated = await recomputeBulkBatchState(ctx, batch);
    ctx.audit({
      bulkSendId: batch.id,
      recipientId: recipient.id,
      status: 'failed',
      errorCode: closedCode,
      batchStatus: updated.status,
    });
    return {
      bulkSendId: batch.id,
      recipientId: recipient.id,
      status: 'failed' as const,
      errorCode: closedCode,
    };
  },
});

const bulkSendList = defineQuery({
  name: 'sign.bulk.list',
  input: zSignBulkListInput,
  access: SIGN_READERS,
  handler: async (ctx, input) => {
    assertUserQuery(ctx);
    let q = ctx.trx
      .selectFrom('ludy_sign.bulk_send')
      .selectAll()
      .where('org_id', '=', ctx.orgId);
    if (input.status) {
      q = q.where('status', '=', input.status);
    }
    if (input.templateId) {
      q = q.where('template_id', '=', input.templateId);
    }
    const rows = await q
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(input.limit)
      .execute();
    return {
      items: rows.map(toBulkSummary),
    };
  },
});

const FORMULA_INJECTION_LEADING = /^[=+\-@\t\r]/;
const STALLED_THRESHOLD_MS = 48 * 3_600_000;

export function formatBulkOpsCsvCell(value: string): string {
  const safe = FORMULA_INJECTION_LEADING.test(value) ? `'${value}` : value;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function resolveBulkRecipientOpsStatus(input: {
  recipientStatus: 'queued' | 'merging' | 'sent' | 'failed' | 'cancelled';
  envelopeStatus: string | null;
  signerStatus: string | null;
  viewedAt: string | null;
  signedAt: string | null;
}): SignBulkOpsStatus {
  if (input.recipientStatus === 'failed') return 'failed';
  if (input.recipientStatus === 'cancelled') return 'cancelled';
  if (input.recipientStatus === 'queued' || input.recipientStatus === 'merging') return 'queued';
  if (input.signerStatus === 'signed' || input.signedAt !== null || input.envelopeStatus === 'completed') {
    return 'signed';
  }
  if (input.signerStatus === 'declined' || input.envelopeStatus === 'declined') {
    return 'declined';
  }
  if (input.envelopeStatus === 'voided' || input.signerStatus === 'voided') {
    return 'cancelled';
  }
  if (input.envelopeStatus === 'expired' || input.signerStatus === 'expired') {
    return 'failed';
  }
  if (input.signerStatus === 'viewed' || input.viewedAt !== null) {
    return 'viewed';
  }
  return 'sent';
}

interface EnrichedBulkRecipientRow {
  id: string;
  rowIndex: number;
  recipientName: string;
  recipientEmail: string | null;
  recipientPhone: string | null;
  crmPartyId: string | null;
  envelopeId: string | null;
  status: 'queued' | 'merging' | 'sent' | 'failed' | 'cancelled';
  opsStatus: SignBulkOpsStatus;
  errorCode: string | null;
  attempts: number;
  processedAt: string | null;
  sentAt: string | null;
  viewedAt: string | null;
  signedAt: string | null;
  envelopeStatus: string | null;
  signerStatus: string | null;
  createdAt: string;
  updatedAt: string;
}

async function loadEnrichedBulkRecipients(
  trx: Parameters<typeof isSignAiStoppedOnTrx>[0],
  orgId: string,
  batch: { id: string; target_role_key: string },
): Promise<{ recipients: EnrichedBulkRecipientRow[]; statusBreakdown: SignBulkStatusBreakdown }> {
  const rows = await trx
    .selectFrom('ludy_sign.bulk_send_recipient')
    .select([
      'id',
      'row_index',
      'recipient_name',
      'recipient_email',
      'recipient_phone',
      'crm_party_id',
      'envelope_id',
      'status',
      'error_code',
      'attempts',
      'processed_at',
      'created_at',
      'updated_at',
    ])
    .where('org_id', '=', orgId)
    .where('bulk_send_id', '=', batch.id)
    .orderBy('row_index', 'asc')
    .execute();

  const envelopeIds = Array.from(
    new Set(rows.map((r) => r.envelope_id).filter((id): id is string => typeof id === 'string')),
  );

  const envelopeById = new Map<
    string,
    { status: string; sentAt: string | null; completedAt: string | null }
  >();
  const signerByEnvelopeId = new Map<
    string,
    { status: string; viewedAt: string | null; signedAt: string | null }
  >();

  if (envelopeIds.length > 0) {
    const [envRows, signerRows] = await Promise.all([
      trx
        .selectFrom('ludy_sign.envelope')
        .select(['id', 'status', 'sent_at', 'completed_at'])
        .where('org_id', '=', orgId)
        .where('id', 'in', envelopeIds)
        .execute(),
      trx
        .selectFrom('ludy_sign.signer')
        .select(['envelope_id', 'status', 'viewed_at', 'signed_at', 'user_id'])
        .where('org_id', '=', orgId)
        .where('envelope_id', 'in', envelopeIds)
        .where('role_key', '=', batch.target_role_key)
        .orderBy('created_at', 'desc')
        .execute(),
    ]);

    for (const env of envRows) {
      envelopeById.set(env.id, {
        status: env.status,
        sentAt: env.sent_at ? new Date(env.sent_at).toISOString() : null,
        completedAt: env.completed_at ? new Date(env.completed_at).toISOString() : null,
      });
    }
    for (const signer of signerRows) {
      if (signer.user_id !== null) continue;
      if (!signerByEnvelopeId.has(signer.envelope_id)) {
        signerByEnvelopeId.set(signer.envelope_id, {
          status: signer.status,
          viewedAt: signer.viewed_at ? new Date(signer.viewed_at).toISOString() : null,
          signedAt: signer.signed_at ? new Date(signer.signed_at).toISOString() : null,
        });
      }
    }
  }

  const statusBreakdown: SignBulkStatusBreakdown = {
    queued: 0,
    sent: 0,
    viewed: 0,
    signed: 0,
    declined: 0,
    failed: 0,
    cancelled: 0,
  };

  const recipients: EnrichedBulkRecipientRow[] = rows.map((r) => {
    const env = r.envelope_id ? envelopeById.get(r.envelope_id) ?? null : null;
    const signer = r.envelope_id ? signerByEnvelopeId.get(r.envelope_id) ?? null : null;
    const processedAt = r.processed_at ? new Date(r.processed_at).toISOString() : null;
    const sentAt = env?.sentAt ?? (r.status === 'sent' ? processedAt : null);
    const viewedAt = signer?.viewedAt ?? null;
    const signedAt = signer?.signedAt ?? (env?.status === 'completed' ? env.completedAt : null);
    const opsStatus = resolveBulkRecipientOpsStatus({
      recipientStatus: r.status,
      envelopeStatus: env?.status ?? null,
      signerStatus: signer?.status ?? null,
      viewedAt,
      signedAt,
    });
    const effectiveErrorCode =
      r.error_code ??
      (opsStatus === 'failed' && (env?.status === 'expired' || signer?.status === 'expired')
        ? 'SIGN_ENVELOPE_EXPIRED'
        : null);

    statusBreakdown[opsStatus] += 1;

    return {
      id: r.id,
      rowIndex: r.row_index,
      recipientName: r.recipient_name,
      recipientEmail: r.recipient_email,
      recipientPhone: r.recipient_phone,
      crmPartyId: r.crm_party_id,
      envelopeId: r.envelope_id,
      status: r.status,
      opsStatus,
      errorCode: effectiveErrorCode,
      attempts: r.attempts,
      processedAt,
      sentAt,
      viewedAt,
      signedAt,
      envelopeStatus: env?.status ?? null,
      signerStatus: signer?.status ?? null,
      createdAt: new Date(r.created_at).toISOString(),
      updatedAt: new Date(r.updated_at).toISOString(),
    };
  });

  return { recipients, statusBreakdown };
}

const bulkSendGet = defineQuery({
  name: 'sign.bulk.get',
  input: zSignBulkGetInput,
  access: SIGN_READERS,
  handler: async (ctx, input) => {
    assertUserQuery(ctx);
    const userId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
    const row = await ctx.trx
      .selectFrom('ludy_sign.bulk_send as b')
      .leftJoin('ludy_sign.template as t', (join) =>
        join.onRef('t.org_id', '=', 'b.org_id').onRef('t.id', '=', 'b.template_id'),
      )
      .selectAll('b')
      .select(['t.title as template_title'])
      .where('b.org_id', '=', ctx.orgId)
      .where('b.id', '=', input.bulkSendId)
      .executeTakeFirst();
    if (!row) {
      throw new DomainError('SIGN_BULK_NOT_FOUND', 404, 'Bulk send batch not found');
    }

    const { recipients, statusBreakdown } = await loadEnrichedBulkRecipients(ctx.trx, ctx.orgId, {
      id: row.id,
      target_role_key: row.target_role_key,
    });

    const canManage = ctx.role === 'owner' || ctx.role === 'admin' || (userId !== null && row.created_by === userId);
    return {
      batch: toBulkSummary(row),
      templateTitle: row.template_title ?? row.title,
      canManage,
      statusBreakdown,
      recipients: recipients.map(({ signerStatus: _signerStatus, ...rest }) => rest),
    };
  },
});

const bulkSendExportCsv = defineQuery({
  name: 'sign.bulk.export_csv',
  input: zSignBulkExportCsvInput,
  access: SIGN_READERS,
  handler: async (ctx, input) => {
    assertUserQuery(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_sign.bulk_send')
      .select(['id', 'target_role_key'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.bulkSendId)
      .executeTakeFirst();
    if (!row) {
      throw new DomainError('SIGN_BULK_NOT_FOUND', 404, 'Bulk send batch not found');
    }

    const { recipients } = await loadEnrichedBulkRecipients(ctx.trx, ctx.orgId, {
      id: row.id,
      target_role_key: row.target_role_key,
    });

    const filter = input.statusFilter ?? 'all';
    const filtered = filter === 'all' ? recipients : recipients.filter((r) => r.opsStatus === filter);
    const locale = input.locale ?? 'vi';
    const headers =
      locale === 'en'
        ? [
            'Row',
            'Recipient Name',
            'Email',
            'Phone',
            'Status',
            'Failure Reason Code',
            'Signed At',
            'Envelope ID',
            'Attempts',
          ]
        : [
            'STT',
            'Tên người nhận',
            'Email',
            'Số điện thoại',
            'Trạng thái',
            'Mã lý do lỗi',
            'Thời điểm ký',
            'Mã hồ sơ ký',
            'Số lần thử',
          ];

    const lines = [headers.map(formatBulkOpsCsvCell).join(',')];
    for (const r of filtered) {
      lines.push(
        [
          String(r.rowIndex),
          r.recipientName,
          r.recipientEmail ?? '',
          r.recipientPhone ?? '',
          r.opsStatus,
          r.errorCode ?? '',
          r.signedAt ?? '',
          r.envelopeId ?? '',
          String(r.attempts),
        ]
          .map(formatBulkOpsCsvCell)
          .join(','),
      );
    }

    const suffix = filter === 'all' ? 'ops' : filter;
    return {
      bulkSendId: row.id,
      filename: `bulk-send-${row.id.slice(0, 8)}-${suffix}.csv`,
      csv: `\uFEFF${lines.join('\r\n')}\r\n`,
      rowCount: filtered.length,
    };
  },
});

const bulkSendAnomalySource = defineQuery({
  name: 'sign.bulk.anomaly_source',
  input: zSignBulkGetInput,
  access: SIGN_READERS,
  handler: async (ctx, input) => {
    assertUserQuery(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_sign.bulk_send')
      .select(['id', 'title', 'status', 'delivery_mode', 'target_role_key'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.bulkSendId)
      .executeTakeFirst();
    if (!row) {
      throw new DomainError('SIGN_BULK_NOT_FOUND', 404, 'Bulk send batch not found');
    }

    const [{ recipients, statusBreakdown }, aiStopped] = await Promise.all([
      loadEnrichedBulkRecipients(ctx.trx, ctx.orgId, {
        id: row.id,
        target_role_key: row.target_role_key,
      }),
      isSignAiStoppedOnTrx(ctx.trx, ctx.orgId),
    ]);

    const nowMs = Date.now();
    const reasonCounts = new Map<string, number>();
    const stalledRecipientIds: string[] = [];
    const invalidRecipientIds: string[] = [];
    let retryableFailed = 0;

    for (const r of recipients) {
      if (r.opsStatus === 'failed') {
        const code = r.errorCode ?? 'SIGN_BULK_DISPATCH_FAILED';
        reasonCounts.set(code, (reasonCounts.get(code) ?? 0) + 1);
      }
      if (
        r.status === 'failed' &&
        r.attempts < SIGN_BULK_MAX_RETRY_ATTEMPTS &&
        r.recipientName !== '[erased]'
      ) {
        retryableFailed += 1;
      }
      const hasInvalidEmail =
        row.delivery_mode === 'email' && (!r.recipientEmail || !isMailAddress(r.recipientEmail));
      if (
        hasInvalidEmail ||
        r.errorCode === 'SIGN_RECIPIENT_ERASED' ||
        r.errorCode === 'SIGN_INVALID_SIGNER' ||
        r.errorCode === 'SIGN_MAIL_FAILED'
      ) {
        invalidRecipientIds.push(r.id);
      }
      if ((r.opsStatus === 'sent' || r.opsStatus === 'viewed') && r.signerStatus !== 'waiting') {
        const anchorIso = r.viewedAt ?? r.sentAt ?? r.processedAt;
        if (anchorIso) {
          const anchorMs = new Date(anchorIso).getTime();
          if (Number.isFinite(anchorMs) && nowMs - anchorMs >= STALLED_THRESHOLD_MS) {
            stalledRecipientIds.push(r.id);
          }
        }
      }
    }

    const failureReasonGroups: SignBulkAnomalyReasonGroup[] = Array.from(reasonCounts.entries())
      .map(([errorCode, count]) => ({ errorCode, count }))
      .sort((a, b) => b.count - a.count || a.errorCode.localeCompare(b.errorCode));

    const counts: SignBulkAnomalyCounts = {
      total: recipients.length,
      failed: statusBreakdown.failed,
      retryableFailed,
      invalidEmailOrErased: invalidRecipientIds.length,
      stalledOver48h: stalledRecipientIds.length,
      declined: statusBreakdown.declined,
      pendingQueued: statusBreakdown.queued,
    };

    return {
      bulkSendId: row.id,
      title: row.title,
      batchStatus: row.status,
      deliveryMode: row.delivery_mode,
      statusBreakdown,
      counts,
      failureReasonGroups,
      stalledRecipientIds,
      invalidRecipientIds,
      aiStopped,
    };
  },
});

const bulkSendPendingRecipients = defineQuery({
  name: 'sign.bulk.pending_recipients',
  input: z.strictObject({ bulkSendId: zId }),
  access: 'system',
  handler: async (ctx, input) => {
    assertSystemQuery(ctx);
    const batch = await ctx.trx
      .selectFrom('ludy_sign.bulk_send')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.bulkSendId)
      .executeTakeFirst();
    if (!batch) {
      return { bulkSendId: input.bulkSendId, batchStatus: null, recipients: [] };
    }
    const recipients = await ctx.trx
      .selectFrom('ludy_sign.bulk_send_recipient as r')
      .leftJoin('ludy_sign.envelope as e', (join) =>
        join.onRef('e.org_id', '=', 'r.org_id').onRef('e.id', '=', 'r.envelope_id'),
      )
      .select([
        'r.id',
        'r.row_index',
        'r.status',
        'r.envelope_id',
        'r.attempts',
        'e.status as envelope_status',
        'e.inspect_status as envelope_inspect_status',
      ])
      .where('r.org_id', '=', ctx.orgId)
      .where('r.bulk_send_id', '=', batch.id)
      .where('r.status', 'in', ['queued', 'merging'])
      .orderBy('r.row_index', 'asc')
      .execute();

    return {
      bulkSendId: batch.id,
      batchStatus: batch.status,
      recipients: recipients.map((r) => ({
        recipientId: r.id,
        rowIndex: r.row_index,
        status: r.status,
        envelopeId: r.envelope_id,
        attempts: r.attempts,
        envelopeStatus: r.envelope_status ?? null,
        envelopeInspectStatus: r.envelope_inspect_status ?? null,
      })),
    };
  },
});

const bulkSendCheckSource = defineQuery({
  name: 'sign.bulk.check_source',
  input: z.strictObject({ templateId: zId }),
  access: SIGN_WRITERS,
  handler: async (ctx, input) => {
    assertUserQuery(ctx);
    const tpl = await ctx.trx
      .selectFrom('ludy_sign.template')
      .select(['id', 'title', 'status', 'merge_variables_json'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.templateId)
      .executeTakeFirst();
    if (!tpl) {
      throw new DomainError('SIGN_TEMPLATE_NOT_FOUND', 404, 'Template not found');
    }

    const docRows = await ctx.trx
      .selectFrom('ludy_sign.template_document')
      .select(['merge_variables_json'])
      .where('org_id', '=', ctx.orgId)
      .where('template_id', '=', tpl.id)
      .orderBy('doc_index', 'asc')
      .execute();

    const unionVars: string[] = [];
    const seen = new Set<string>();
    for (const d of docRows) {
      for (const v of parseMergeVariables(d.merge_variables_json)) {
        if (!seen.has(v)) {
          seen.add(v);
          unionVars.push(v);
        }
      }
    }
    const mergeVariables = unionVars.length > 0 ? unionVars : parseMergeVariables(tpl.merge_variables_json);

    const aiStopped = await isSignAiStoppedOnTrx(ctx.trx, ctx.orgId);

    return {
      templateId: tpl.id,
      title: tpl.title,
      status: tpl.status,
      mergeVariables,
      aiStopped,
    };
  },
});

const bulkSendCleanupStale = defineCommand({
  name: 'sign.bulk.cleanup_stale',
  input: z.strictObject({
    cutoffIso: z.iso.datetime({ offset: true }),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  writes: [tableWrite(signManifest.tables, 'ludy_sign', 'bulk_send_recipient', ['merge_values_json', 'updated_at'])],
  handler: async (ctx, input) => {
    assertSystemCommand(ctx);
    const { rows } = await sql<{ cleared: number }>`
      SELECT ludy_sign.cleanup_org_bulk_sends(${input.cutoffIso}::timestamptz) AS cleared
    `.execute(ctx.trx);
    const cleared = Number(rows[0]?.cleared ?? 0);
    ctx.audit({ cleared });
    return { cleared };
  },
});


export const signBulkCommands: SignCommandList = [
  bulkSendCreate,
  bulkSendCancel,
  bulkSendCancelPending,
  bulkSendRetryFailed,
  bulkSendMintLink,
  bulkSendProcessRecipient,
  bulkSendSendMergedRecipient,
  bulkSendMarkRecipientFailed,
  bulkSendCleanupStale,
];

export const signBulkQueries: SignQueryList = [
  bulkSendList,
  bulkSendGet,
  bulkSendExportCsv,
  bulkSendAnomalySource,
  bulkSendPendingRecipients,
  bulkSendCheckSource,
];
