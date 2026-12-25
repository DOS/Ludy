// SPDX-License-Identifier: AGPL-3.0-only
// Runtime.execute() command and query handlers for eSign Slice 2a (#3526):
// reusable templates, Approver/CC template roles, one-click envelope instantiation, and direct signing link management.
import { sql } from 'kysely';
import { z } from 'zod';
import { EXTRACT_LIMITS } from '@ludy/extract-contract';
import {
  SIGN_DIRECT_PAGE_PATH,
  SIGN_DOCX_MAX_MERGE_VARS,
  SIGN_DOCX_VAR_KEY_PATTERN,
  SIGN_MAX_APPROVERS,
  SIGN_MAX_FIELDS,
  SIGN_MAX_PACKET_DOCS,
  SIGN_MAX_PAGES,
  SIGN_MAX_SIGNERS,
  SIGN_SHA256_HEX_PATTERN,
  zId,
  zSignDirectIntakeSchema,
  zSignStarterPreplacedField,
  zSignTemplateArchiveInput,
  zSignTemplateCreateFromEnvelopeInput,
  zSignTemplateCreateInput,
  type SignTemplateRoleLabelStyle,
  type SignTemplateStarterConfig,
  zSignTemplateDirectLinkRotateInput,
  zSignTemplateDirectLinkSetInput,
  zSignTemplateDocumentAddInput,
  zSignTemplateDocumentRemoveInput,
  zSignTemplateDocumentReorderInput,
  zSignTemplateFieldsSetInput,
  zSignTemplateInstallStarterCommandInput,
  zSignTemplateInstantiateInput,
  zSignTemplateListInput,
  zSignTemplateListStartersInput,
  zSignTemplateRolesSetInput,
  zSignSharedSummary,
  zSignTemplateStarterConfig,
  zSignTemplateUpdateInput,
  type SignDirectIntakeField,
  type zSignTemplateDirectLinkDetail,
  type zSignTemplateDirectLinkSummary,
} from '@ludy/kernel-contract';
import { tableWrite, validateSignFieldLogicGraph } from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandContext,
} from '@ludy/kernel-runtime';
import {
  assertCanUseProjectAcceptanceSource,
  insertEnvelopeGuardingProjectAcceptance,
} from './acceptance.ts';
import { resolveMemberDisplayMap } from './approval.ts';
import { verifySourceDocxProvenance } from './docx-convert.ts';
import { appendSigningEvent } from './events.ts';
import { freezeEnvelopeDepositSnapshot } from './deposit.ts';
import { assertCanAccessEnvelopeRow, assertCanCreateEnvelopeForSource } from './hr-visibility.ts';
import {
  assertCanAccessMeetingMinutesEnvelopeRow,
  assertCanCreateMeetingMinutesEnvelope,
} from './meeting-visibility.ts';
import { signManifest } from './manifest.ts';
import {
  ENVELOPE_PAGE_TEXT_WRITE_COLS,
  upsertEnvelopeDocumentPageTexts,
} from './page-text.ts';
import { generateRawSigningToken, hashSigningToken } from './sealing.ts';
import { envelopeCadenceColumnsOf, readOrgReminderDefaults, resolveDefaultEnvelopeExpiry } from './reminders.ts';
import { enqueueSignWebhookEvent } from './webhooks.ts';
import { ENVELOPE_DEPOSIT_FREEZE_WRITE,
  MAIL_MESSAGE_WRITE,
  SIGNING_EVENT_WRITE,
  SIGNING_OTP_INVALIDATE_WRITE,
  SIGNING_TOKEN_WRITE,
  SIGN_MAX_LINK_HOURS,
  SIGN_READERS,
  SIGN_WRITERS,
  WEBHOOK_DELIVERY_ENQUEUE_WRITE,
  actorLabelOfCtx,
  assertSystemCommand,
  assertSystemQuery,
  assertUserQuery,
  assertValidEnvelopeExpiry,
  expireEnvelopeInTrx,
  formatSignMicroNorm,
  normalizeNormalizedFieldBoxes,
  parseDetectedTags,
  parseFieldCondition,
  parseFieldFormula,
  parseFieldOptions,
  parseFieldValidation,
  parsePageDimensions,
  parseSharedSummary,
  requireSignSourceFile,
  rethrowSignInvalidSigner,
  sanitizeSharedSummaryForWrite,
  sendDraftEnvelope,
  serializeFieldCondition,
  serializeFieldFormula,
  serializeFieldOptionsForType,
  serializeFieldValidation,
  toSignMicroNorm,
  userIdOf,
  zSignInspectDetectedTags,
  zSignInspectPageDimensions,
  type IssuedSigningLink, type SignCommandList, type SignQueryList } from './shared.ts';
import { computeSignQuoteTable } from './quote-table.ts';
import {
  buildA4PageDimensions,
  neutralizeContractInputText,
} from './contract-drafter.ts';
import {
  computeVnSmeStarterLayout,
  getVnSmeStarterTemplate,
  listVnSmeStarterTemplates,
} from './starter-templates.ts';

function parseStarterConfig(raw: unknown): SignTemplateStarterConfig | null {
  if (raw === null || raw === undefined) return null;
  const parsed = zSignTemplateStarterConfig.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function sanitizeStarterConfigForWrite(config: SignTemplateStarterConfig): SignTemplateStarterConfig {
  const cleanOpt = (v: string | null | undefined, maxLen: number): string | null => {
    if (v === null || v === undefined) return null;
    const cleaned = neutralizeContractInputText(v).slice(0, maxLen);
    return cleaned.length > 0 ? cleaned : null;
  };
  return {
    version: 1,
    templateKind: config.templateKind,
    partyA: {
      name: neutralizeContractInputText(config.partyA.name).slice(0, 200) || 'Doanh nghiệp của bạn (Bên A)',
      taxCode: cleanOpt(config.partyA.taxCode, 32),
      address: cleanOpt(config.partyA.address, 300),
      representative: cleanOpt(config.partyA.representative, 160),
      roleTitle: cleanOpt(config.partyA.roleTitle, 120),
    },
    ...(config.defaultPartyB
      ? {
          defaultPartyB: {
            ...(config.defaultPartyB.name
              ? { name: neutralizeContractInputText(config.defaultPartyB.name).slice(0, 200) }
              : {}),
            taxCode: cleanOpt(config.defaultPartyB.taxCode, 32),
            address: cleanOpt(config.defaultPartyB.address, 300),
            representative: cleanOpt(config.defaultPartyB.representative, 160),
            roleTitle: cleanOpt(config.defaultPartyB.roleTitle, 120),
          },
        }
      : {}),
    defaultScopeSummary: neutralizeContractInputText(config.defaultScopeSummary).slice(0, 3000),
    defaultContractValue: config.defaultContractValue ?? null,
    currency: config.currency ?? 'VND',
    defaultExpiryMonths: config.defaultExpiryMonths ?? null,
    customClauses: (config.customClauses ?? [])
      .map((c) => ({
        heading: neutralizeContractInputText(c.heading).slice(0, 200),
        body: neutralizeContractInputText(c.body).slice(0, 3000),
        proposedByAi: Boolean(c.proposedByAi),
      }))
      .filter((c) => c.heading.length > 0 && c.body.length > 0),
  };
}

const templateTarget = (input: { templateId: string }) => ({ type: 'sign.template', id: input.templateId });

const TEMPLATE_DIRECT_LINK_WRITE = tableWrite(signManifest.tables, 'ludy_sign', 'template_direct_link', [
  'org_id',
  'template_id',
  'token_sha256',
  'enabled',
  'require_email_otp',
  'listed_on_public_hub',
  'max_uses',
  'uses_count',
  'expires_at',
  'intake_schema_json',
  'revoked_at',
  'revoked_by',
  'last_rotated_at',
  'created_by',
  'created_at',
  'updated_at',
]);

const TEMPLATE_DOCUMENT_WRITE = tableWrite(signManifest.tables, 'ludy_sign', 'template_document', [
  'org_id',
  'template_id',
  'doc_index',
  'title',
  'file_id',
  'storage_key',
  'generation',
  'source_sha256',
  'source_docx_file_id',
  'source_docx_storage_key',
  'source_docx_generation',
  'source_docx_sha256',
  'merge_variables_json',
  'inspect_status',
  'inspect_error',
  'page_count',
  'page_dimensions_json',
  'detected_tags_json',
  'created_at',
  'updated_at',
]);

function cleanDocumentTitle(rawTitle: string | undefined, fallbackFilename: string): string {
  const raw = (rawTitle ?? '').replace(/[\r\n\t\0]/g, ' ').trim();
  if (raw.length > 0) return raw.slice(0, 300);
  const leaf = fallbackFilename.split(/[\\/]/).pop() ?? '';
  const stripped = leaf.replace(/[\r\n\t\0]/g, ' ').trim();
  return (stripped || 'Tài liệu').slice(0, 300);
}

async function assertNonConfidentialTemplateFile(
  ctx: CommandContext,
  fileId: string,
  errorMessage: string,
): Promise<void> {
  const { rows: confidentialRefs } = await sql<{ restricted: boolean }>`
    SELECT (
      EXISTS (
        SELECT 1 FROM ludy_sign.envelope e
        WHERE e.org_id = ${ctx.orgId}::uuid
          AND e.source_kind IN ('hr_contract', 'meeting_minutes')
          AND e.source_file_id = ${fileId}::uuid
      )
      OR EXISTS (
        SELECT 1
        FROM ludy_sign.envelope_document ed
        JOIN ludy_sign.envelope e
          ON e.org_id = ed.org_id
         AND e.id = ed.envelope_id
        WHERE ed.org_id = ${ctx.orgId}::uuid
          AND ed.file_id = ${fileId}::uuid
          AND e.source_kind IN ('hr_contract', 'meeting_minutes')
      )
    ) AS restricted
  `.execute(ctx.trx);
  if (confidentialRefs[0]?.restricted) {
    throw new DomainError('SIGN_FORBIDDEN', 403, errorMessage);
  }
}

function assertTemplateMergeVarUnionWithinLimit(varLists: readonly (readonly string[])[]): string[] {
  const union: string[] = [];
  const seen = new Set<string>();
  for (const list of varLists) {
    for (const v of list) {
      if (!seen.has(v)) {
        seen.add(v);
        union.push(v);
        if (union.length > SIGN_DOCX_MAX_MERGE_VARS) {
          throw new DomainError(
            'SIGN_DOCX_TOO_MANY_MERGE_VARS',
            422,
            `Total unique Word merge variables across template documents cannot exceed ${SIGN_DOCX_MAX_MERGE_VARS}`,
          );
        }
      }
    }
  }
  return union;
}

type DirectLinkDetail = z.infer<typeof zSignTemplateDirectLinkDetail>;
type DirectLinkSummary = z.infer<typeof zSignTemplateDirectLinkSummary>;

interface DirectLinkMutationSqlResult {
  id: string | null;
  enabled: boolean;
  requireEmailOtp: boolean;
  listedOnPublicHub?: boolean;
  maxUses: number | null;
  usesCount: number;
  expiresAt: string | null;
  intakeSchema?: unknown;
  minted: boolean;
  revokedCount: number;
  lastRotatedAt: string | null;
}

function parseDirectIntakeSchema(raw: unknown): SignDirectIntakeField[] | null {
  if (raw === null || raw === undefined) return null;
  const parsed = zSignDirectIntakeSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function parseDirectLinkJson(raw: unknown): DirectLinkDetail | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== 'string' || typeof obj.enabled !== 'boolean') return null;
  const intakeSchema = parseDirectIntakeSchema(obj.intakeSchema);
  return {
    id: obj.id,
    enabled: obj.enabled,
    requireEmailOtp: Boolean(obj.requireEmailOtp),
    listedOnPublicHub: Boolean(obj.listedOnPublicHub),
    maxUses: typeof obj.maxUses === 'number' ? obj.maxUses : null,
    usesCount: typeof obj.usesCount === 'number' ? obj.usesCount : 0,
    expiresAt: typeof obj.expiresAt === 'string' ? obj.expiresAt : null,
    ...(intakeSchema ? { intakeSchema } : { intakeSchema: null }),
    lastRotatedAt: typeof obj.lastRotatedAt === 'string' ? obj.lastRotatedAt : null,
    createdAt: typeof obj.createdAt === 'string' ? obj.createdAt : new Date(String(obj.createdAt)).toISOString(),
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : new Date(String(obj.updatedAt)).toISOString(),
  };
}

function toDirectLinkSummary(detail: DirectLinkDetail | null): DirectLinkSummary | null {
  if (!detail) return null;
  return {
    enabled: detail.enabled,
    requireEmailOtp: detail.requireEmailOtp,
    listedOnPublicHub: Boolean(detail.listedOnPublicHub),
    maxUses: detail.maxUses ?? null,
    usesCount: detail.usesCount ?? 0,
    expiresAt: detail.expiresAt ?? null,
    intakeFieldCount: detail.intakeSchema?.length ?? 0,
    lastRotatedAt: detail.lastRotatedAt,
  };
}

async function lockTemplate(ctx: CommandContext, templateId: string) {
  const row = await ctx.trx
    .selectFrom('ludy_sign.template')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', templateId)
    .forUpdate()
    .executeTakeFirst();
  if (!row) throw new DomainError('SIGN_TEMPLATE_NOT_FOUND', 404, 'Template not found');
  return row;
}

function assertTemplateEditable(status: string): void {
  if (status === 'archived') {
    throw new DomainError('SIGN_TEMPLATE_ARCHIVED', 409, 'Archived templates cannot be modified');
  }
}

export function parseMergeVariables(raw: unknown): string[] {
  const parsed = z
    .array(z.string().regex(SIGN_DOCX_VAR_KEY_PATTERN))
    .max(SIGN_DOCX_MAX_MERGE_VARS)
    .safeParse(raw);
  return parsed.success ? [...new Set(parsed.data)] : [];
}

async function resolveVerifiedSourceDocxMeta(
  ctx: CommandContext,
  params: {
    sourceDocxSha256?: string | undefined;
    sourceDocxFileId?: string | undefined;
    pdfSha256: string;
  },
): Promise<{
  fileId: string | null;
  storageKey: string | null;
  generation: string | null;
  sha256: string | null;
  mergeVariables: string[];
}> {
  const { sourceDocxSha256, sourceDocxFileId, pdfSha256 } = params;
  if (!sourceDocxSha256 && !sourceDocxFileId) {
    return { fileId: null, storageKey: null, generation: null, sha256: null, mergeVariables: [] };
  }
  if (!sourceDocxSha256) {
    throw new DomainError(
      'SIGN_INVALID_SOURCE_FILE',
      422,
      'sourceDocxSha256 is required when attaching a source Word file',
    );
  }
  const provenance = await verifySourceDocxProvenance(ctx, sourceDocxSha256, pdfSha256);
  const mergeVariables = provenance.detectedVariables;
  const requireStoredDocx = Boolean(sourceDocxFileId) || mergeVariables.length > 0;

  let docxRowQuery = ctx.trx
    .selectFrom('ludy_kernel.file')
    .select(['id', 'storage_key', 'generation', 'sha256', 'source', 'created_by'])
    .where('org_id', '=', ctx.orgId)
    .where('sha256', '=', sourceDocxSha256)
    .where('source', '=', 'sign_template_docx');
  if (sourceDocxFileId) {
    docxRowQuery = docxRowQuery.where('id', '=', sourceDocxFileId);
  }
  const docxRow = await docxRowQuery.executeTakeFirst();

  if (!docxRow) {
    if (requireStoredDocx) {
      throw new DomainError(
        'SIGN_INVALID_SOURCE_FILE',
        422,
        'Source Word (.docx) file record is missing or unverified for this template',
      );
    }
    return { fileId: null, storageKey: null, generation: null, sha256: null, mergeVariables: [] };
  }

  const { rows: readableRows } = await sql<{ allowed: boolean }>`
    SELECT ludy_sign.can_read_sign_file(${docxRow.id}::uuid) AS allowed
  `.execute(ctx.trx);
  if (!readableRows[0]?.allowed) {
    throw new DomainError('SIGN_INVALID_SOURCE_FILE', 422, 'Source Word (.docx) file is not readable');
  }
  await assertNonConfidentialTemplateFile(
    ctx,
    docxRow.id,
    'Confidential HR contract or meeting minutes documents cannot be attached as template Word sources',
  );

  return {
    fileId: docxRow.id,
    storageKey: docxRow.storage_key,
    generation: docxRow.generation,
    sha256: docxRow.sha256,
    mergeVariables,
  };
}

async function findPassedInspectForFile(
  ctx: CommandContext,
  file: { id: string; storage_key: string; generation: string; sha256: string },
): Promise<{ pageCount: number; pageDimensionsJson: unknown; detectedTagsJson: unknown } | null> {
  const existingTplDoc = await ctx.trx
    .selectFrom('ludy_sign.template_document')
    .select(['page_count', 'page_dimensions_json', 'detected_tags_json'])
    .where('org_id', '=', ctx.orgId)
    .where('file_id', '=', file.id)
    .where('storage_key', '=', file.storage_key)
    .where('generation', '=', file.generation)
    .where('source_sha256', '=', file.sha256)
    .where('inspect_status', '=', 'passed')
    .where('page_count', 'is not', null)
    .orderBy('created_at', 'desc')
    .limit(1)
    .executeTakeFirst();
  if (existingTplDoc && existingTplDoc.page_count !== null) {
    return {
      pageCount: existingTplDoc.page_count,
      pageDimensionsJson: existingTplDoc.page_dimensions_json,
      detectedTagsJson: existingTplDoc.detected_tags_json,
    };
  }

  const existingTpl = await ctx.trx
    .selectFrom('ludy_sign.template')
    .select(['page_count', 'page_dimensions_json', 'detected_tags_json'])
    .where('org_id', '=', ctx.orgId)
    .where('source_file_id', '=', file.id)
    .where('source_storage_key', '=', file.storage_key)
    .where('source_generation', '=', file.generation)
    .where('source_sha256', '=', file.sha256)
    .where('inspect_status', '=', 'passed')
    .where('page_count', 'is not', null)
    .orderBy('created_at', 'desc')
    .limit(1)
    .executeTakeFirst();
  if (existingTpl && existingTpl.page_count !== null) {
    return {
      pageCount: existingTpl.page_count,
      pageDimensionsJson: existingTpl.page_dimensions_json,
      detectedTagsJson: existingTpl.detected_tags_json,
    };
  }

  const existingEnvDoc = await ctx.trx
    .selectFrom('ludy_sign.envelope_document')
    .select(['page_count', 'page_dimensions_json', 'detected_tags_json'])
    .where('org_id', '=', ctx.orgId)
    .where('file_id', '=', file.id)
    .where('storage_key', '=', file.storage_key)
    .where('generation', '=', file.generation)
    .where('source_sha256', '=', file.sha256)
    .where('inspect_status', '=', 'passed')
    .where('page_count', 'is not', null)
    .orderBy('created_at', 'desc')
    .limit(1)
    .executeTakeFirst();
  if (existingEnvDoc && existingEnvDoc.page_count !== null) {
    return {
      pageCount: existingEnvDoc.page_count,
      pageDimensionsJson: existingEnvDoc.page_dimensions_json,
      detectedTagsJson: existingEnvDoc.detected_tags_json,
    };
  }

  const existingEnv = await ctx.trx
    .selectFrom('ludy_sign.envelope')
    .select(['page_count', 'page_dimensions_json', 'detected_tags_json'])
    .where('org_id', '=', ctx.orgId)
    .where('source_file_id', '=', file.id)
    .where('source_storage_key', '=', file.storage_key)
    .where('source_generation', '=', file.generation)
    .where('source_sha256', '=', file.sha256)
    .where('inspect_status', '=', 'passed')
    .where('page_count', 'is not', null)
    .orderBy('created_at', 'desc')
    .limit(1)
    .executeTakeFirst();
  if (existingEnv && existingEnv.page_count !== null) {
    return {
      pageCount: existingEnv.page_count,
      pageDimensionsJson: existingEnv.page_dimensions_json,
      detectedTagsJson: existingEnv.detected_tags_json,
    };
  }
  return null;
}

async function loadTemplateRoles(ctx: CommandContext, templateId: string) {
  return ctx.trx
    .selectFrom('ludy_sign.template_role')
    .select(['id', 'role_key', 'signer_role', 'role_label', 'routing_order', 'delivery_mode', 'require_email_otp', 'fixed_user_id', 'created_at'])
    .where('org_id', '=', ctx.orgId)
    .where('template_id', '=', templateId)
    .orderBy('routing_order', 'asc')
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .execute();
}

function validateDirectLinkRoleShape(
  routingMode: string,
  roles: ReadonlyArray<{ signer_role: string; routing_order: number; fixed_user_id: string | null }>,
): { valid: true; fixedUserId: string | null } | { valid: false } {
  const activeRoles = roles.filter((r) => r.signer_role !== 'cc');
  const unfixed = activeRoles.filter((r) => r.fixed_user_id === null);
  const fixed = activeRoles.filter((r) => r.fixed_user_id !== null);
  if (unfixed.length !== 1 || fixed.length > 1) {
    return { valid: false };
  }
  if (fixed.length === 1) {
    const ext = unfixed[0]!;
    const ctr = fixed[0]!;
    if (
      routingMode !== 'sequential' ||
      ext.routing_order >= ctr.routing_order ||
      (ctr.signer_role !== 'signer' && ctr.signer_role !== 'approver')
    ) {
      return { valid: false };
    }
    return { valid: true, fixedUserId: ctr.fixed_user_id };
  }
  return { valid: true, fixedUserId: null };
}

async function assertDirectLinkEligible(ctx: CommandContext, templateId: string) {
  const row = await lockTemplate(ctx, templateId);
  if (row.status !== 'active') {
    throw new DomainError('SIGN_TEMPLATE_NOT_ACTIVE', 409, 'Direct signing links require an active template');
  }
  const defaultApprover = await ctx.trx
    .selectFrom('ludy_sign.template_approver')
    .select(['id'])
    .where('org_id', '=', ctx.orgId)
    .where('template_id', '=', templateId)
    .limit(1)
    .executeTakeFirst();
  if (defaultApprover) {
    throw new DomainError(
      'SIGN_APPROVAL_REQUIRED',
      409,
      'Templates with default pre-send approvers cannot enable public direct signing links',
    );
  }
  const tdRows = await ctx.trx
    .selectFrom('ludy_sign.template_document')
    .select(['id'])
    .where('org_id', '=', ctx.orgId)
    .where('template_id', '=', templateId)
    .execute();
  if (tdRows.length > 1) {
    throw new DomainError(
      'SIGN_DIRECT_LINK_MULTI_DOC_UNSUPPORTED',
      422,
      'Multi-document templates do not support direct signing links or the Public Hub',
    );
  }
  if (row.inspect_status !== 'passed' || row.page_count === null) {
    throw new DomainError('SIGN_TEMPLATE_NOT_INSPECTED', 409, 'Source PDF must pass inspection before enabling a direct signing link');
  }
  if (parseMergeVariables(row.merge_variables_json).length > 0 && !row.source_docx_file_id) {
    throw new DomainError(
      'SIGN_DIRECT_LINK_MERGE_VARS_UNSUPPORTED',
      422,
      'Word merge templates require a verified source .docx file to support direct signing links',
    );
  }
  const roles = await loadTemplateRoles(ctx, templateId);
  const shape = validateDirectLinkRoleShape(row.routing_mode, roles);
  if (!shape.valid) {
    throw new DomainError(
      'SIGN_DIRECT_LINK_SINGLE_ROLE_REQUIRED',
      422,
      'Direct signing links require one unfixed external role and optionally one sequential fixed internal countersigner',
    );
  }
  if (shape.fixedUserId) {
    const member = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select(['user_id'])
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', shape.fixedUserId)
      .where('role', 'in', ['owner', 'admin', 'member'])
      .executeTakeFirst();
    if (!member) {
      throw new DomainError(
        'SIGN_DIRECT_LINK_SINGLE_ROLE_REQUIRED',
        422,
        'Assigned internal countersigner must be an active organization writer',
      );
    }
  }
  return row;
}

export const templateList = defineQuery({
  name: 'sign.template.list',
  input: zSignTemplateListInput,
  access: SIGN_READERS,
  handler: async (ctx, input) => {
    assertUserQuery(ctx);
    let q = ctx.trx
      .selectFrom('ludy_sign.template as t')
      .select([
        't.id',
        't.title',
        't.description',
        't.routing_mode',
        't.subject',
        't.message',
        't.expires_in_hours',
        't.status',
        't.inspect_status',
        't.inspect_error',
        't.page_count',
        't.source_docx_file_id',
        't.merge_variables_json',
        't.starter_config_json',
        't.version',
        't.approval_mode',
        't.archived_at',
        't.created_at',
        't.updated_at',
        sql<unknown>`ludy_sign.template_direct_link_state(t.id)`.as('direct_link_state'),
      ])
      .where('t.org_id', '=', ctx.orgId);

    if (input.status) q = q.where('t.status', '=', input.status);
    if (input.query) {
      const escaped = input.query.replace(/[\\%_]/g, '\\$&');
      q = q.where('t.title', 'ilike', `%${escaped}%`);
    }

    const rows = await q.orderBy('t.created_at', 'desc').orderBy('t.id', 'desc').limit(input.limit).execute();
    if (rows.length === 0) return { items: [] };

    const ids = rows.map((r) => r.id);
    const roleRows = await ctx.trx
      .selectFrom('ludy_sign.template_role')
      .select(['id', 'template_id', 'signer_role'])
      .where('org_id', '=', ctx.orgId)
      .where('template_id', 'in', ids)
      .execute();

    const fieldRows = await ctx.trx
      .selectFrom('ludy_sign.template_field')
      .select(['template_id', 'template_role_id', 'field_type', 'required'])
      .where('org_id', '=', ctx.orgId)
      .where('template_id', 'in', ids)
      .execute();

    const docRows = await ctx.trx
      .selectFrom('ludy_sign.template_document')
      .select(['template_id', 'source_docx_file_id', 'inspect_status'])
      .where('org_id', '=', ctx.orgId)
      .where('template_id', 'in', ids)
      .execute();

    const roleCountByTpl = new Map<string, { total: number; nonCc: number; signerIds: string[] }>();
    for (const r of roleRows) {
      const cur = roleCountByTpl.get(r.template_id) ?? { total: 0, nonCc: 0, signerIds: [] };
      cur.total += 1;
      if (r.signer_role !== 'cc') cur.nonCc += 1;
      if (r.signer_role === 'signer') cur.signerIds.push(r.id);
      roleCountByTpl.set(r.template_id, cur);
    }
    const fieldCountByTpl = new Map<string, number>();
    const fieldRolesByTpl = new Map<string, Set<string>>();
    const requiredSigRolesByTpl = new Map<string, Set<string>>();
    for (const f of fieldRows) {
      fieldCountByTpl.set(f.template_id, (fieldCountByTpl.get(f.template_id) ?? 0) + 1);
      let rolesWithFields = fieldRolesByTpl.get(f.template_id);
      if (!rolesWithFields) {
        rolesWithFields = new Set<string>();
        fieldRolesByTpl.set(f.template_id, rolesWithFields);
      }
      rolesWithFields.add(f.template_role_id);
      if (f.required && (f.field_type === 'signature' || f.field_type === 'stamp')) {
        let sigRoles = requiredSigRolesByTpl.get(f.template_id);
        if (!sigRoles) {
          sigRoles = new Set<string>();
          requiredSigRolesByTpl.set(f.template_id, sigRoles);
        }
        sigRoles.add(f.template_role_id);
      }
    }
    const docCountByTpl = new Map<string, number>();
    const hasDocxByTpl = new Map<string, boolean>();
    const anyDocInspectFailedByTpl = new Map<string, boolean>();
    const anyDocInspectPendingByTpl = new Map<string, boolean>();
    for (const d of docRows) {
      docCountByTpl.set(d.template_id, (docCountByTpl.get(d.template_id) ?? 0) + 1);
      if (d.source_docx_file_id !== null) {
        hasDocxByTpl.set(d.template_id, true);
      }
      if (d.inspect_status === 'failed') {
        anyDocInspectFailedByTpl.set(d.template_id, true);
      } else if (d.inspect_status === 'pending') {
        anyDocInspectPendingByTpl.set(d.template_id, true);
      }
    }

    const approverRows = await ctx.trx
      .selectFrom('ludy_sign.template_approver')
      .select(['template_id'])
      .where('org_id', '=', ctx.orgId)
      .where('template_id', 'in', ids)
      .execute();
    const approverCountByTpl = new Map<string, number>();
    for (const a of approverRows) {
      approverCountByTpl.set(a.template_id, (approverCountByTpl.get(a.template_id) ?? 0) + 1);
    }

    return {
      items: rows.map((r) => {
        const counts = roleCountByTpl.get(r.id) ?? { total: 0, nonCc: 0, signerIds: [] };
        const rolesWithFields = fieldRolesByTpl.get(r.id);
        const sigRoles = requiredSigRolesByTpl.get(r.id);
        let signerRolesWithoutFields = 0;
        let signerRolesWithoutSignature = 0;
        for (const signerId of counts.signerIds) {
          if (!rolesWithFields?.has(signerId)) signerRolesWithoutFields += 1;
          if (!sigRoles?.has(signerId)) signerRolesWithoutSignature += 1;
        }
        const link = parseDirectLinkJson(r.direct_link_state);
        const starterCfg = parseStarterConfig(r.starter_config_json);
        return {
          id: r.id,
          title: r.title,
          description: r.description,
          routingMode: r.routing_mode,
          approvalMode: r.approval_mode,
          approverCount: approverCountByTpl.get(r.id) ?? 0,
          isStarterReflow: starterCfg !== null,
          starterKind: starterCfg ? starterCfg.templateKind : null,
          subject: r.subject,
          message: r.message,
          expiresInHours: r.expires_in_hours,
          status: r.status,
          inspectStatus: r.inspect_status,
          inspectError: r.inspect_error,
          pageCount: r.page_count,
          documentCount: docCountByTpl.get(r.id) ?? 1,
          roleCount: counts.total,
          nonCcRoleCount: counts.nonCc,
          signerRoleCount: counts.signerIds.length,
          signerRolesWithoutFields,
          signerRolesWithoutSignature,
          anyDocumentInspectFailed: anyDocInspectFailedByTpl.get(r.id) === true,
          anyDocumentInspectPending: anyDocInspectPendingByTpl.get(r.id) === true,
          fieldCount: fieldCountByTpl.get(r.id) ?? 0,
          hasSourceDocx: r.source_docx_file_id !== null || hasDocxByTpl.get(r.id) === true,
          mergeVariables: parseMergeVariables(r.merge_variables_json),
          directLink: toDirectLinkSummary(link),
          version: r.version,
          archivedAt: r.archived_at ? new Date(r.archived_at).toISOString() : null,
          createdAt: new Date(r.created_at).toISOString(),
          updatedAt: new Date(r.updated_at).toISOString(),
        };
      }),
    };
  },
});

const templateGet = defineQuery({
  name: 'sign.template.get',
  input: z.strictObject({ templateId: zId }),
  access: SIGN_READERS,
  handler: async (ctx, input) => {
    assertUserQuery(ctx);
    const tpl = await ctx.trx
      .selectFrom('ludy_sign.template')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.templateId)
      .executeTakeFirst();
    if (!tpl) throw new DomainError('SIGN_TEMPLATE_NOT_FOUND', 404, 'Template not found');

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
        'created_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('template_id', '=', tpl.id)
      .orderBy('routing_order', 'asc')
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute();

    const roleKeyById = new Map(roles.map((r) => [r.id, r.role_key]));

    const docRows = await ctx.trx
      .selectFrom('ludy_sign.template_document as td')
      .leftJoin('ludy_kernel.file as f', (join) =>
        join.onRef('f.org_id', '=', 'td.org_id').onRef('f.id', '=', 'td.file_id'),
      )
      .select([
        'td.id',
        'td.doc_index',
        'td.title',
        'td.file_id',
        'td.source_sha256',
        'td.source_docx_file_id',
        'td.source_docx_sha256',
        'td.merge_variables_json',
        'td.inspect_status',
        'td.inspect_error',
        'td.page_count',
        'td.page_dimensions_json',
        'td.detected_tags_json',
        'td.created_at',
        'td.updated_at',
        'f.size_bytes',
      ])
      .where('td.org_id', '=', ctx.orgId)
      .where('td.template_id', '=', tpl.id)
      .orderBy('td.doc_index', 'asc')
      .orderBy('td.id', 'asc')
      .execute();

    let documents: Array<{
      id: string | null;
      docIndex: number;
      title: string;
      fileId: string;
      sourceSha256: string;
      sourceDocxFileId: string | null;
      sourceDocxSha256: string | null;
      mergeVariables: string[];
      inspectStatus: 'pending' | 'passed' | 'failed';
      inspectError: string | null;
      pageCount: number | null;
      pageDimensions: ReturnType<typeof parsePageDimensions>;
      detectedTags: ReturnType<typeof parseDetectedTags>;
      sizeBytes: number | null;
      createdAt: string;
      updatedAt: string;
    }>;

    if (docRows.length > 0) {
      documents = docRows.map((d) => ({
        id: d.id,
        docIndex: d.doc_index,
        title: d.title,
        fileId: d.file_id,
        sourceSha256: d.source_sha256,
        sourceDocxFileId: d.source_docx_file_id,
        sourceDocxSha256: d.source_docx_sha256,
        mergeVariables: parseMergeVariables(d.merge_variables_json),
        inspectStatus: d.inspect_status,
        inspectError: d.inspect_error,
        pageCount: d.page_count,
        pageDimensions: parsePageDimensions(d.page_dimensions_json),
        detectedTags: parseDetectedTags(d.detected_tags_json, d.page_count),
        sizeBytes: d.size_bytes !== null && d.size_bytes !== undefined ? Number(d.size_bytes) : null,
        createdAt: new Date(d.created_at).toISOString(),
        updatedAt: new Date(d.updated_at).toISOString(),
      }));
    } else {
      const baseFile = await ctx.trx
        .selectFrom('ludy_kernel.file')
        .select(['size_bytes'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', tpl.source_file_id)
        .executeTakeFirst();
      documents = [
        {
          id: null,
          docIndex: 1,
          title: tpl.title,
          fileId: tpl.source_file_id,
          sourceSha256: tpl.source_sha256,
          sourceDocxFileId: tpl.source_docx_file_id,
          sourceDocxSha256: tpl.source_docx_sha256,
          mergeVariables: parseMergeVariables(tpl.merge_variables_json),
          inspectStatus: tpl.inspect_status,
          inspectError: tpl.inspect_error,
          pageCount: tpl.page_count,
          pageDimensions: parsePageDimensions(tpl.page_dimensions_json),
          detectedTags: parseDetectedTags(tpl.detected_tags_json, tpl.page_count),
          sizeBytes: baseFile ? Number(baseFile.size_bytes) : null,
          createdAt: new Date(tpl.created_at).toISOString(),
          updatedAt: new Date(tpl.updated_at).toISOString(),
        },
      ];
    }

    const unionMergeVars: string[] = [];
    const seenVars = new Set<string>();
    for (const d of documents) {
      for (const v of d.mergeVariables) {
        if (!seenVars.has(v)) {
          seenVars.add(v);
          unionMergeVars.push(v);
        }
      }
    }
    const mergedVarsFallback = parseMergeVariables(tpl.merge_variables_json);
    const effectiveMergeVariables = unionMergeVars.length > 0 ? unionMergeVars : mergedVarsFallback;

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

    const { rows: linkRows } = await sql<{ state: unknown }>`
      SELECT ludy_sign.template_direct_link_state(${tpl.id}::uuid) AS state
    `.execute(ctx.trx);
    const directLink = parseDirectLinkJson(linkRows[0]?.state ?? null);

    const approverRows = await ctx.trx
      .selectFrom('ludy_sign.template_approver')
      .select(['id', 'step_order', 'approver_user_id'])
      .where('org_id', '=', ctx.orgId)
      .where('template_id', '=', tpl.id)
      .orderBy('step_order', 'asc')
      .orderBy('id', 'asc')
      .execute();
    const approverNames = await resolveMemberDisplayMap(
      ctx.trx,
      approverRows.map((a) => a.approver_user_id),
    );

    return {
      template: {
        id: tpl.id,
        title: tpl.title,
        description: tpl.description,
        routingMode: tpl.routing_mode,
        approvalMode: tpl.approval_mode,
        allowDelegation: tpl.allow_delegation,
        subject: tpl.subject,
        message: tpl.message,
        expiresInHours: tpl.expires_in_hours,
        status: tpl.status,
        inspectStatus: tpl.inspect_status,
        inspectError: tpl.inspect_error,
        sourceFileId: tpl.source_file_id,
        sourceSha256: tpl.source_sha256,
        sourceDocxFileId: tpl.source_docx_file_id,
        sourceDocxSha256: tpl.source_docx_sha256,
        mergeVariables: effectiveMergeVariables,
        starterConfig: parseStarterConfig(tpl.starter_config_json),
        pageCount: tpl.page_count,
        pageDimensions: parsePageDimensions(tpl.page_dimensions_json),
        detectedTags: parseDetectedTags(tpl.detected_tags_json, tpl.page_count),
        shareSummaryWithSigners: Boolean(tpl.share_summary_with_signers),
        sharedSummary: parseSharedSummary(tpl.shared_summary_json, tpl.page_count),
        version: tpl.version,
        archivedAt: tpl.archived_at ? new Date(tpl.archived_at).toISOString() : null,
        createdBy: tpl.created_by,
        createdAt: new Date(tpl.created_at).toISOString(),
        updatedAt: new Date(tpl.updated_at).toISOString(),
      },
      documents,
      roles: roles.map((r) => ({
        id: r.id,
        roleKey: r.role_key,
        signerRole: r.signer_role,
        roleLabel: r.role_label,
        routingOrder: r.routing_order,
        deliveryMode: r.delivery_mode,
        requireEmailOtp: r.require_email_otp,
        fixedUserId: r.fixed_user_id ?? null,
      })),
      fields: fields.map((f) => ({
        id: f.id,
        templateRoleId: f.template_role_id,
        roleKey: roleKeyById.get(f.template_role_id) ?? 'r1',
        docIndex: f.doc_index ?? 1,
        fieldKey: f.field_key ?? null,
        fieldType: f.field_type,
        pageNumber: f.page_number,
        xNorm: Number(f.x_norm),
        yNorm: Number(f.y_norm),
        wNorm: Number(f.w_norm),
        hNorm: Number(f.h_norm),
        label: f.label,
        required: f.required,
        fontSizePt: f.font_size_pt,
        options: parseFieldOptions(f.options_json),
        condition: parseFieldCondition(f.condition_json),
        formula: parseFieldFormula(f.formula_json),
        validation: parseFieldValidation(f.validation_json),
      })),
      directLink,
      approvers: approverRows.map((a) => ({
        id: a.id,
        stepOrder: a.step_order,
        approverUserId: a.approver_user_id,
        approverName: approverNames.get(a.approver_user_id) ?? a.approver_user_id,
      })),
    };
  },
});

export interface SignTemplateInspectJobData {
  id: string;
  documentId?: string;
  status: string;
  inspectStatus: string;
  sourceStorageKey: string;
  sourceGeneration: string;
  sourceSha256: string;
  pendingDocuments?: Array<{
    id: string;
    docIndex: number;
    inspectStatus: string;
    sourceStorageKey: string;
    sourceGeneration: string;
    sourceSha256: string;
  }>;
}

const templateInspectJobData = defineQuery({
  name: 'sign.template.inspect_job_data',
  input: z.strictObject({ templateId: zId, documentId: zId.optional() }),
  access: 'system',
  handler: async (ctx, input): Promise<SignTemplateInspectJobData | null> => {
    assertSystemQuery(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_sign.template')
      .select(['id', 'status', 'inspect_status', 'source_storage_key', 'source_generation', 'source_sha256'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.templateId)
      .executeTakeFirst();
    if (!row) return null;

    if (input.documentId) {
      const doc = await ctx.trx
        .selectFrom('ludy_sign.template_document')
        .select(['id', 'inspect_status', 'storage_key', 'generation', 'source_sha256'])
        .where('org_id', '=', ctx.orgId)
        .where('template_id', '=', row.id)
        .where('id', '=', input.documentId)
        .executeTakeFirst();
      if (!doc) return null;
      return {
        id: row.id,
        documentId: doc.id,
        status: row.status,
        inspectStatus: doc.inspect_status,
        sourceStorageKey: doc.storage_key,
        sourceGeneration: doc.generation,
        sourceSha256: doc.source_sha256,
      };
    }

    const pendingDocs = await ctx.trx
      .selectFrom('ludy_sign.template_document')
      .select(['id', 'doc_index', 'inspect_status', 'storage_key', 'generation', 'source_sha256'])
      .where('org_id', '=', ctx.orgId)
      .where('template_id', '=', row.id)
      .where('inspect_status', '=', 'pending')
      .orderBy('doc_index', 'asc')
      .orderBy('id', 'asc')
      .execute();

    return {
      id: row.id,
      status: row.status,
      inspectStatus: row.inspect_status,
      sourceStorageKey: row.source_storage_key,
      sourceGeneration: row.source_generation,
      sourceSha256: row.source_sha256,
      ...(pendingDocs.length > 0
        ? {
            pendingDocuments: pendingDocs.map((d) => ({
              id: d.id,
              docIndex: d.doc_index,
              inspectStatus: d.inspect_status,
              sourceStorageKey: d.storage_key,
              sourceGeneration: d.generation,
              sourceSha256: d.source_sha256,
            })),
          }
        : {}),
    };
  },
});

export const templateCreate = defineCommand({
  name: 'sign.template.create',
  input: zSignTemplateCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: SIGN_WRITERS,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'template', [
      'org_id',
      'title',
      'description',
      'routing_mode',
      'allow_delegation',
      'subject',
      'message',
      'expires_in_hours',
      'source_file_id',
      'source_storage_key',
      'source_generation',
      'source_sha256',
      'inspect_status',
      'page_count',
      'page_dimensions_json',
      'detected_tags_json',
      'share_summary_with_signers',
      'shared_summary_json',
      'source_docx_file_id',
      'source_docx_storage_key',
      'source_docx_generation',
      'source_docx_sha256',
      'merge_variables_json',
      'starter_config_json',
      'approval_mode',
      'status',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'template_document', [
      'org_id',
      'template_id',
      'doc_index',
      'title',
      'file_id',
      'storage_key',
      'generation',
      'source_sha256',
      'source_docx_file_id',
      'source_docx_storage_key',
      'source_docx_generation',
      'source_docx_sha256',
      'merge_variables_json',
      'inspect_status',
      'page_count',
      'page_dimensions_json',
      'detected_tags_json',
      'created_at',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'template_role', [
      'org_id',
      'template_id',
      'role_key',
      'signer_role',
      'role_label',
      'routing_order',
      'delivery_mode',
      'require_email_otp',
      'fixed_user_id',
      'created_at',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'template_field', [
      'org_id',
      'template_id',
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
      'created_at',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'template_approver', [
      'org_id',
      'template_id',
      'step_order',
      'approver_user_id',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input) => {
    const userId = userIdOf(ctx);

    interface TemplateDocSeed {
      docIndex: number;
      title: string;
      fileId: string;
      storageKey: string;
      generation: string;
      sourceSha256: string;
      sourceDocxFileId?: string | null;
      sourceDocxStorageKey?: string | null;
      sourceDocxGeneration?: string | null;
      sourceDocxSha256?: string | null;
      mergeVariables?: string[];
      inspectStatus: 'pending' | 'passed';
      pageCount: number | null;
      pageDimensionsJson: unknown;
      detectedTagsJson: unknown;
    }

    let docSeeds: TemplateDocSeed[] = [];
    const envDocIdToDocIndex = new Map<string, number>();
    const tplDocIndexRemap = new Map<number, number>();
    let sourceMeta: {
      sourceFileId: string;
      sourceStorageKey: string;
      sourceGeneration: string;
      sourceSha256: string;
      description: string | null;
      routingMode: 'parallel' | 'sequential';
      approvalMode: 'sequential' | 'all' | 'any';
      allowDelegation: boolean;
      subject: string | null;
      message: string | null;
      expiresInHours: number | null;
      shareSummaryWithSigners: boolean;
      sharedSummaryJson: string | null;
      inspectStatus: 'pending' | 'passed';
      initialTplPageCount: number | null;
      initialTplPageDimensionsJson: unknown;
      initialTplDetectedTagsJson: unknown;
      sourceEnvelopeId: string | null;
      sourceTemplateId: string | null;
    };

    const resolveClonedDocxMeta = async (params: {
      sourceDocxFileId: string | null;
      sourceDocxSha256: string | null;
      rawMergeVariablesJson: unknown;
    }): Promise<{
      fileId: string | null;
      storageKey: string | null;
      generation: string | null;
      sha256: string | null;
      mergeVariables: string[];
    }> => {
      const mergeVariables = parseMergeVariables(params.rawMergeVariablesJson);
      if (!params.sourceDocxFileId) {
        return {
          fileId: null,
          storageKey: null,
          generation: null,
          sha256: null,
          mergeVariables,
        };
      }
      const docxRow = await ctx.trx
        .selectFrom('ludy_kernel.file')
        .select(['id', 'storage_key', 'generation', 'sha256'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', params.sourceDocxFileId)
        .where('source', '=', 'sign_template_docx')
        .executeTakeFirst();
      if (!docxRow || (params.sourceDocxSha256 && docxRow.sha256 !== params.sourceDocxSha256)) {
        throw new DomainError(
          'SIGN_INVALID_SOURCE_FILE',
          422,
          'Source Word (.docx) file record is missing or unverified for this template',
        );
      }
      const { rows: readableRows } = await sql<{ allowed: boolean }>`
        SELECT ludy_sign.can_read_sign_file(${docxRow.id}::uuid) AS allowed
      `.execute(ctx.trx);
      if (!readableRows[0]?.allowed) {
        throw new DomainError('SIGN_INVALID_SOURCE_FILE', 422, 'Source Word (.docx) file is not readable');
      }
      await assertNonConfidentialTemplateFile(
        ctx,
        docxRow.id,
        'Confidential HR contract or meeting minutes documents cannot be attached as template Word sources',
      );
      return {
        fileId: docxRow.id,
        storageKey: docxRow.storage_key,
        generation: docxRow.generation,
        sha256: docxRow.sha256,
        mergeVariables,
      };
    };

    if (input.sourceTemplateId) {
      const srcTpl = await ctx.trx
        .selectFrom('ludy_sign.template')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.sourceTemplateId)
        .forShare()
        .executeTakeFirst();
      if (!srcTpl) {
        throw new DomainError('SIGN_TEMPLATE_NOT_FOUND', 404, 'Template not found');
      }

      const srcDocs = await ctx.trx
        .selectFrom('ludy_sign.template_document')
        .select([
          'id',
          'doc_index',
          'title',
          'file_id',
          'storage_key',
          'generation',
          'source_sha256',
          'source_docx_file_id',
          'source_docx_sha256',
          'merge_variables_json',
          'inspect_status',
          'page_count',
          'page_dimensions_json',
          'detected_tags_json',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('template_id', '=', srcTpl.id)
        .orderBy('doc_index', 'asc')
        .orderBy('id', 'asc')
        .limit(SIGN_MAX_PACKET_DOCS + 1)
        .forShare()
        .execute();

      const rawDocItems =
        srcDocs.length > 0
          ? srcDocs.map((sd) => ({
              oldDocIndex: sd.doc_index,
              title: sd.title,
              fileId: sd.file_id,
              sourceDocxFileId: sd.source_docx_file_id,
              sourceDocxSha256: sd.source_docx_sha256,
              mergeVariablesJson: sd.merge_variables_json,
              inspectStatus: sd.inspect_status,
              pageCount: sd.page_count,
              pageDimensionsJson: sd.page_dimensions_json,
              detectedTagsJson: sd.detected_tags_json,
            }))
          : [
              {
                oldDocIndex: 1,
                title: input.title,
                fileId: srcTpl.source_file_id,
                sourceDocxFileId: srcTpl.source_docx_file_id,
                sourceDocxSha256: srcTpl.source_docx_sha256,
                mergeVariablesJson: srcTpl.merge_variables_json,
                inspectStatus: srcTpl.inspect_status,
                pageCount: srcTpl.page_count,
                pageDimensionsJson: srcTpl.page_dimensions_json,
                detectedTagsJson: srcTpl.detected_tags_json,
              },
            ];

      if (rawDocItems.length > SIGN_MAX_PACKET_DOCS) {
        throw new DomainError(
          'SIGN_PACKET_DOC_LIMIT',
          422,
          `A template bundle can contain at most ${SIGN_MAX_PACKET_DOCS} documents`,
        );
      }

      let totalPdfBytes = 0;
      let totalPages = 0;
      let allPassed = true;
      for (let idx = 0; idx < rawDocItems.length; idx += 1) {
        const raw = rawDocItems[idx]!;
        if (raw.inspectStatus === 'failed') {
          throw new DomainError('SIGN_INSPECT_FAILED', 409, 'Source template PDF inspection failed');
        }
        const pdfFile = await requireSignSourceFile(ctx, raw.fileId);
        await assertNonConfidentialTemplateFile(
          ctx,
          pdfFile.id,
          'Confidential HR contract or meeting minutes documents cannot be converted into organization-wide templates',
        );
        totalPdfBytes += pdfFile.sizeBytes;
        if (totalPdfBytes > EXTRACT_LIMITS.maxFileBytes) {
          throw new DomainError(
            'SIGN_PACKET_SIZE_LIMIT',
            422,
            'Total PDF size across template documents exceeds 25 MiB limit',
          );
        }
        const clonedDocx = await resolveClonedDocxMeta({
          sourceDocxFileId: raw.sourceDocxFileId,
          sourceDocxSha256: raw.sourceDocxSha256,
          rawMergeVariablesJson: raw.mergeVariablesJson,
        });
        const passed = raw.inspectStatus === 'passed' && raw.pageCount !== null;
        const reused = passed
          ? {
              pageCount: raw.pageCount!,
              pageDimensionsJson: raw.pageDimensionsJson,
              detectedTagsJson: raw.detectedTagsJson,
            }
          : await findPassedInspectForFile(ctx, pdfFile);
        if (!reused) {
          allPassed = false;
        } else {
          totalPages += reused.pageCount;
        }
        const docIndex = idx + 1;
        tplDocIndexRemap.set(raw.oldDocIndex, docIndex);
        docSeeds.push({
          docIndex,
          title: cleanDocumentTitle(raw.title, pdfFile.filename),
          fileId: pdfFile.id,
          storageKey: pdfFile.storage_key,
          generation: pdfFile.generation,
          sourceSha256: pdfFile.sha256,
          sourceDocxFileId: clonedDocx.fileId,
          sourceDocxStorageKey: clonedDocx.storageKey,
          sourceDocxGeneration: clonedDocx.generation,
          sourceDocxSha256: clonedDocx.sha256,
          mergeVariables: clonedDocx.mergeVariables,
          inspectStatus: reused ? 'passed' : 'pending',
          pageCount: reused ? reused.pageCount : null,
          pageDimensionsJson: reused ? reused.pageDimensionsJson : null,
          detectedTagsJson: reused ? reused.detectedTagsJson : null,
        });
      }

      assertTemplateMergeVarUnionWithinLimit(docSeeds.map((s) => s.mergeVariables ?? []));
      if (allPassed && totalPages > SIGN_MAX_PAGES) {
        throw new DomainError(
          'SIGN_PAGE_LIMIT_EXCEEDED',
          422,
          `Total template pages (${totalPages}) exceed ${SIGN_MAX_PAGES} page limit`,
        );
      }

      const maxSummaryPage = allPassed ? totalPages : srcTpl.page_count;
      const parsedSrcSummary = parseSharedSummary(srcTpl.shared_summary_json, maxSummaryPage);
      const cleanSharedSummary = sanitizeSharedSummaryForWrite(parsedSrcSummary, maxSummaryPage);
      const firstDoc = docSeeds[0]!;
      sourceMeta = {
        sourceFileId: firstDoc.fileId,
        sourceStorageKey: firstDoc.storageKey,
        sourceGeneration: firstDoc.generation,
        sourceSha256: firstDoc.sourceSha256,
        description: input.description !== undefined ? input.description : srcTpl.description,
        routingMode: input.routingMode ?? srcTpl.routing_mode,
        approvalMode: srcTpl.approval_mode,
        allowDelegation: input.allowDelegation ?? srcTpl.allow_delegation,
        subject: input.subject !== undefined ? input.subject : srcTpl.subject,
        message: input.message !== undefined ? input.message : srcTpl.message,
        expiresInHours: input.expiresInHours !== undefined ? input.expiresInHours : srcTpl.expires_in_hours,
        shareSummaryWithSigners: Boolean(srcTpl.share_summary_with_signers) && cleanSharedSummary !== null,
        sharedSummaryJson: cleanSharedSummary ? JSON.stringify(cleanSharedSummary) : null,
        inspectStatus: allPassed ? 'passed' : 'pending',
        // Seed parent row with doc 1's verified inspection metadata so template_guard() matches doc 1;
        // template_document_sync() then aggregates multi-doc page_count, page_dimensions_json, and merge_variables_json.
        initialTplPageCount: allPassed ? firstDoc.pageCount : null,
        initialTplPageDimensionsJson: allPassed ? firstDoc.pageDimensionsJson : null,
        initialTplDetectedTagsJson: allPassed ? firstDoc.detectedTagsJson : null,
        sourceEnvelopeId: null,
        sourceTemplateId: srcTpl.id,
      };
    } else if (input.sourceEnvelopeId) {
      const env = await ctx.trx
        .selectFrom('ludy_sign.envelope')
        .select([
          'id',
          'title',
          'status',
          'source_kind',
          'source_id',
          'created_by',
          'retained_org_visible',
          'retained_reader_ids',
          'routing_mode',
          'allow_delegation',
          'subject',
          'message',
          'source_file_id',
          'source_storage_key',
          'source_generation',
          'source_sha256',
          'inspect_status',
          'page_count',
          'page_dimensions_json',
          'detected_tags_json',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.sourceEnvelopeId)
        .forShare()
        .executeTakeFirst();
      if (!env) throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Source envelope not found');
      assertCanAccessEnvelopeRow(ctx, env, 'Source envelope not found');
      await assertCanAccessMeetingMinutesEnvelopeRow(ctx, env, 'Source envelope not found');
      if (env.source_kind === 'hr_contract' || env.source_kind === 'meeting_minutes') {
        throw new DomainError(
          'SIGN_FORBIDDEN',
          403,
          'Confidential HR contract or meeting minutes envelopes cannot be converted into organization-wide templates',
        );
      }
      // Save-as-template copies a contract the org has already sent. Drafts,
      // voided, declined or expired envelopes stay out (#8426), checked after
      // the access and confidentiality guards so those keep their 404/403.
      if (env.status !== 'sent' && env.status !== 'in_progress' && env.status !== 'completed') {
        throw new DomainError(
          'SIGN_ENVELOPE_NOT_ACTIVE',
          409,
          'Only sent, in progress or completed envelopes can be saved as a template',
        );
      }
      const envDocs = await ctx.trx
        .selectFrom('ludy_sign.envelope_document')
        .select([
          'id',
          'doc_index',
          'title',
          'file_id',
          'storage_key',
          'generation',
          'source_sha256',
          'inspect_status',
          'page_count',
          'page_dimensions_json',
          'detected_tags_json',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', env.id)
        .orderBy('doc_index', 'asc')
        .orderBy('id', 'asc')
        .execute();

      if (envDocs.length > 0) {
        let totalPages = 0;
        let allPassed = true;
        const combinedDims: unknown[] = [];
        for (let idx = 0; idx < envDocs.length; idx++) {
          const ed = envDocs[idx]!;
          if (ed.inspect_status === 'failed') {
            throw new DomainError('SIGN_INSPECT_FAILED', 409, 'Source envelope PDF inspection failed');
          }
          const docIndex = idx + 1;
          envDocIdToDocIndex.set(ed.id, docIndex);
          const passed = ed.inspect_status === 'passed' && ed.page_count !== null;
          const reused = passed
            ? {
                pageCount: ed.page_count!,
                pageDimensionsJson: ed.page_dimensions_json,
                detectedTagsJson: ed.detected_tags_json,
              }
            : await findPassedInspectForFile(ctx, {
                id: ed.file_id,
                storage_key: ed.storage_key,
                generation: ed.generation,
                sha256: ed.source_sha256,
              });
          if (!reused) {
            allPassed = false;
          } else {
            totalPages += reused.pageCount;
            if (Array.isArray(reused.pageDimensionsJson)) {
              combinedDims.push(...reused.pageDimensionsJson);
            }
          }
          docSeeds.push({
            docIndex,
            title: ed.title,
            fileId: ed.file_id,
            storageKey: ed.storage_key,
            generation: ed.generation,
            sourceSha256: ed.source_sha256,
            inspectStatus: reused ? 'passed' : 'pending',
            pageCount: reused ? reused.pageCount : null,
            pageDimensionsJson: reused ? reused.pageDimensionsJson : null,
            detectedTagsJson: reused ? reused.detectedTagsJson : null,
          });
        }
        if (allPassed && totalPages > SIGN_MAX_PAGES) {
          throw new DomainError(
            'SIGN_PAGE_LIMIT_EXCEEDED',
            422,
            `Total template pages (${totalPages}) exceed ${SIGN_MAX_PAGES} page limit`,
          );
        }
        const firstDoc = docSeeds[0]!;
        sourceMeta = {
          sourceFileId: firstDoc.fileId,
          sourceStorageKey: firstDoc.storageKey,
          sourceGeneration: firstDoc.generation,
          sourceSha256: firstDoc.sourceSha256,
          description: input.description ?? null,
          routingMode: input.routingMode ?? env.routing_mode,
          approvalMode: 'sequential',
          allowDelegation: input.allowDelegation ?? env.allow_delegation,
          subject: input.subject !== undefined ? input.subject : env.subject,
          message: input.message !== undefined ? input.message : env.message,
          expiresInHours: input.expiresInHours ?? null,
          shareSummaryWithSigners: false,
          sharedSummaryJson: null,
          inspectStatus: allPassed ? 'passed' : 'pending',
          initialTplPageCount: allPassed ? firstDoc.pageCount : null,
          initialTplPageDimensionsJson: allPassed ? firstDoc.pageDimensionsJson : null,
          initialTplDetectedTagsJson: allPassed ? firstDoc.detectedTagsJson : null,
          sourceEnvelopeId: env.id,
          sourceTemplateId: null,
        };
      } else {
        if (!env.source_file_id || !env.source_storage_key || !env.source_generation) {
          throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Source envelope not found');
        }
        const baseFile = {
          id: env.source_file_id,
          storage_key: env.source_storage_key,
          generation: env.source_generation,
          sha256: env.source_sha256,
        };
        if (env.inspect_status === 'failed') {
          throw new DomainError('SIGN_INSPECT_FAILED', 409, 'Source envelope PDF inspection failed');
        }
        const passed = env.inspect_status === 'passed' && env.page_count !== null;
        const reused = passed
          ? {
              pageCount: env.page_count!,
              pageDimensionsJson: env.page_dimensions_json,
              detectedTagsJson: env.detected_tags_json,
            }
          : await findPassedInspectForFile(ctx, baseFile);
        const seed: TemplateDocSeed = {
          docIndex: 1,
          title: input.title,
          fileId: baseFile.id,
          storageKey: baseFile.storage_key,
          generation: baseFile.generation,
          sourceSha256: baseFile.sha256,
          inspectStatus: reused ? 'passed' : 'pending',
          pageCount: reused ? reused.pageCount : null,
          pageDimensionsJson: reused ? reused.pageDimensionsJson : null,
          detectedTagsJson: reused ? reused.detectedTagsJson : null,
        };
        docSeeds = [seed];
        sourceMeta = {
          sourceFileId: baseFile.id,
          sourceStorageKey: baseFile.storage_key,
          sourceGeneration: baseFile.generation,
          sourceSha256: baseFile.sha256,
          description: input.description ?? null,
          routingMode: input.routingMode ?? env.routing_mode,
          approvalMode: 'sequential',
          allowDelegation: input.allowDelegation ?? env.allow_delegation,
          subject: input.subject !== undefined ? input.subject : env.subject,
          message: input.message !== undefined ? input.message : env.message,
          expiresInHours: input.expiresInHours ?? null,
          shareSummaryWithSigners: false,
          sharedSummaryJson: null,
          inspectStatus: seed.inspectStatus,
          initialTplPageCount: seed.pageCount,
          initialTplPageDimensionsJson: seed.pageDimensionsJson,
          initialTplDetectedTagsJson: seed.detectedTagsJson,
          sourceEnvelopeId: env.id,
          sourceTemplateId: null,
        };
      }
    } else {
      const file = await requireSignSourceFile(ctx, input.sourceFileId!);
      await assertNonConfidentialTemplateFile(
        ctx,
        file.id,
        'Confidential HR contract or meeting minutes documents cannot be converted into organization-wide templates',
      );
      const reused = await findPassedInspectForFile(ctx, file);
      const hasStarterRenderedMeta = Boolean(input.starterConfig && input.starterRenderedPageCount);
      const effectiveSeedInspectStatus: 'pending' | 'passed' =
        reused || hasStarterRenderedMeta ? 'passed' : 'pending';
      const effectiveSeedPageCount = reused
        ? reused.pageCount
        : hasStarterRenderedMeta
          ? input.starterRenderedPageCount!
          : null;
      const effectiveSeedPageDimensions = reused
        ? reused.pageDimensionsJson
        : hasStarterRenderedMeta
          ? buildA4PageDimensions(input.starterRenderedPageCount!)
          : null;
      const seed: TemplateDocSeed = {
        docIndex: 1,
        title: cleanDocumentTitle(input.title, file.filename),
        fileId: file.id,
        storageKey: file.storage_key,
        generation: file.generation,
        sourceSha256: file.sha256,
        inspectStatus: effectiveSeedInspectStatus,
        pageCount: effectiveSeedPageCount,
        pageDimensionsJson: effectiveSeedPageDimensions,
        detectedTagsJson: reused ? reused.detectedTagsJson : null,
      };
      docSeeds = [seed];
      sourceMeta = {
        sourceFileId: file.id,
        sourceStorageKey: file.storage_key,
        sourceGeneration: file.generation,
        sourceSha256: file.sha256,
        description: input.description ?? null,
        routingMode: input.routingMode ?? 'parallel',
        approvalMode: 'sequential',
        allowDelegation: input.allowDelegation ?? false,
        subject: input.subject ?? null,
        message: input.message ?? null,
        expiresInHours: input.expiresInHours ?? null,
        shareSummaryWithSigners: false,
        sharedSummaryJson: null,
        inspectStatus: seed.inspectStatus,
        initialTplPageCount: seed.pageCount,
        initialTplPageDimensionsJson: seed.pageDimensionsJson,
        initialTplDetectedTagsJson: seed.detectedTagsJson,
        sourceEnvelopeId: null,
        sourceTemplateId: null,
      };
    }

    const firstSeed = docSeeds[0]!;
    const docxMeta = sourceMeta.sourceTemplateId
      ? {
          fileId: firstSeed.sourceDocxFileId ?? null,
          storageKey: firstSeed.sourceDocxStorageKey ?? null,
          generation: firstSeed.sourceDocxGeneration ?? null,
          sha256: firstSeed.sourceDocxSha256 ?? null,
          mergeVariables: assertTemplateMergeVarUnionWithinLimit(docSeeds.map((s) => s.mergeVariables ?? [])),
        }
      : await resolveVerifiedSourceDocxMeta(ctx, {
          sourceDocxSha256: input.sourceDocxSha256,
          sourceDocxFileId: input.sourceDocxFileId,
          pdfSha256: sourceMeta.sourceSha256,
        });

    const desiredStatus =
      input.status ?? (sourceMeta.sourceTemplateId && sourceMeta.inspectStatus === 'passed' ? 'active' : 'draft');
    if (desiredStatus === 'active' && sourceMeta.inspectStatus !== 'passed') {
      throw new DomainError('SIGN_TEMPLATE_NOT_INSPECTED', 409, 'Source PDF must pass inspection before template becomes active');
    }

    const serializeJson = (v: unknown): string | null =>
      v === null || v === undefined ? null : typeof v === 'string' ? v : JSON.stringify(v);

    const tpl = await ctx.trx
      .insertInto('ludy_sign.template')
      .values({
        org_id: ctx.orgId,
        title: input.title,
        description: sourceMeta.description,
        routing_mode: sourceMeta.routingMode,
        approval_mode: sourceMeta.approvalMode,
        allow_delegation: sourceMeta.allowDelegation,
        subject: sourceMeta.subject,
        message: sourceMeta.message,
        expires_in_hours: sourceMeta.expiresInHours,
        source_file_id: sourceMeta.sourceFileId,
        source_storage_key: sourceMeta.sourceStorageKey,
        source_generation: sourceMeta.sourceGeneration,
        source_sha256: sourceMeta.sourceSha256,
        source_docx_file_id: docxMeta.fileId,
        source_docx_storage_key: docxMeta.storageKey,
        source_docx_generation: docxMeta.generation,
        source_docx_sha256: docxMeta.sha256,
        merge_variables_json: JSON.stringify(docxMeta.mergeVariables),
        starter_config_json: input.starterConfig
          ? JSON.stringify(sanitizeStarterConfigForWrite(input.starterConfig))
          : null,
        inspect_status: sourceMeta.inspectStatus,
        page_count: sourceMeta.initialTplPageCount,
        page_dimensions_json: serializeJson(sourceMeta.initialTplPageDimensionsJson),
        detected_tags_json: serializeJson(sourceMeta.initialTplDetectedTagsJson),
        share_summary_with_signers: sourceMeta.shareSummaryWithSigners,
        shared_summary_json: sourceMeta.sharedSummaryJson,
        status: desiredStatus,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id', 'status', 'inspect_status', 'version'])
      .executeTakeFirstOrThrow();

    const insertedDocs = await ctx.trx
      .insertInto('ludy_sign.template_document')
      .values(
        docSeeds.map((seed) => {
          const seedDocxFileId = sourceMeta.sourceTemplateId
            ? (seed.sourceDocxFileId ?? null)
            : seed.docIndex === 1
              ? docxMeta.fileId
              : null;
          const seedDocxStorageKey = sourceMeta.sourceTemplateId
            ? (seed.sourceDocxStorageKey ?? null)
            : seed.docIndex === 1
              ? docxMeta.storageKey
              : null;
          const seedDocxGeneration = sourceMeta.sourceTemplateId
            ? (seed.sourceDocxGeneration ?? null)
            : seed.docIndex === 1
              ? docxMeta.generation
              : null;
          const seedDocxSha256 = sourceMeta.sourceTemplateId
            ? (seed.sourceDocxSha256 ?? null)
            : seed.docIndex === 1
              ? docxMeta.sha256
              : null;
          const seedMergeVars = sourceMeta.sourceTemplateId
            ? JSON.stringify(seed.mergeVariables ?? [])
            : seed.docIndex === 1
              ? JSON.stringify(docxMeta.mergeVariables)
              : '[]';
          return {
            org_id: ctx.orgId,
            template_id: tpl.id,
            doc_index: seed.docIndex,
            title: seed.title,
            file_id: seed.fileId,
            storage_key: seed.storageKey,
            generation: seed.generation,
            source_sha256: seed.sourceSha256,
            source_docx_file_id: seedDocxFileId,
            source_docx_storage_key: seedDocxStorageKey,
            source_docx_generation: seedDocxGeneration,
            source_docx_sha256: seedDocxSha256,
            merge_variables_json: seedMergeVars,
            inspect_status: seed.inspectStatus,
            page_count: seed.pageCount,
            page_dimensions_json: serializeJson(seed.pageDimensionsJson),
            detected_tags_json: serializeJson(seed.detectedTagsJson),
            created_at: ctx.now,
            updated_at: ctx.now,
          };
        }),
      )
      .returning(['id', 'doc_index', 'inspect_status'])
      .execute();

    if (sourceMeta.sourceTemplateId && input.copyRolesAndFields !== false) {
      const srcRoles = await ctx.trx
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
          'created_at',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('template_id', '=', sourceMeta.sourceTemplateId)
        .orderBy('routing_order', 'asc')
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .limit(SIGN_MAX_SIGNERS)
        .forShare()
        .execute();

      const srcApprovers = await ctx.trx
        .selectFrom('ludy_sign.template_approver')
        .select(['step_order', 'approver_user_id'])
        .where('org_id', '=', ctx.orgId)
        .where('template_id', '=', sourceMeta.sourceTemplateId)
        .orderBy('step_order', 'asc')
        .orderBy('id', 'asc')
        .limit(SIGN_MAX_APPROVERS)
        .forShare()
        .execute();

      const candidateUserIds = Array.from(
        new Set([
          ...srcRoles.flatMap((r) => (r.fixed_user_id ? [r.fixed_user_id] : [])),
          ...srcApprovers.map((a) => a.approver_user_id),
        ]),
      );
      const activeWriterIds = new Set<string>();
      if (candidateUserIds.length > 0) {
        const { rows: memberRows } = await sql<{ user_id: string; role: string }>`
          SELECT user_id, role
          FROM ludy_sign.active_member_roles_for_users(${ctx.orgId}::uuid, ${candidateUserIds}::uuid[])
        `.execute(ctx.trx);
        for (const m of memberRows) {
          activeWriterIds.add(m.user_id);
        }
      }

      const oldRoleIdToNewRole = new Map<string, { id: string; routingOrder: number }>();
      if (srcRoles.length > 0) {
        let insertedRoles: Array<{ id: string }>;
        try {
          insertedRoles = await ctx.trx
            .insertInto('ludy_sign.template_role')
            .values(
              srcRoles.map((r) => ({
                org_id: ctx.orgId,
                template_id: tpl.id,
                role_key: r.role_key,
                signer_role: r.signer_role,
                role_label: r.role_label,
                routing_order: r.routing_order,
                delivery_mode: r.delivery_mode,
                require_email_otp: r.signer_role === 'cc' ? false : r.require_email_otp,
                fixed_user_id:
                  r.signer_role !== 'cc' && r.fixed_user_id && activeWriterIds.has(r.fixed_user_id)
                    ? r.fixed_user_id
                    : null,
                created_at: ctx.now,
                updated_at: ctx.now,
              })),
            )
            .returning(['id'])
            .execute();
        } catch (err) {
          rethrowSignInvalidSigner(err);
        }
        srcRoles.forEach((r, idx) => {
          const inserted = insertedRoles[idx];
          if (inserted) {
            oldRoleIdToNewRole.set(r.id, { id: inserted.id, routingOrder: r.routing_order });
          }
        });

        const srcFields = await ctx.trx
          .selectFrom('ludy_sign.template_field')
          .select([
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
          .where('template_id', '=', sourceMeta.sourceTemplateId)
          .orderBy('doc_index', 'asc')
          .orderBy('page_number', 'asc')
          .orderBy('id', 'asc')
          .limit(SIGN_MAX_FIELDS)
          .forShare()
          .execute();

        const keepLogic = input.copyFieldLogic !== false;
        const clonedTplFields = srcFields.flatMap((f) => {
          const mappedRole = oldRoleIdToNewRole.get(f.template_role_id);
          if (!mappedRole) return [];
          const rawDocIdx = f.doc_index ?? 1;
          const targetDocIndex = tplDocIndexRemap.get(rawDocIdx) ?? (rawDocIdx >= 1 && rawDocIdx <= docSeeds.length ? rawDocIdx : null);
          if (!targetDocIndex) return [];

          const isResetFormula = !keepLogic && f.field_type === 'formula';
          const effectiveType = isResetFormula ? ('number' as const) : f.field_type;
          const clonedOptions = isResetFormula ? null : parseFieldOptions(f.options_json);
          const clonedCondition = keepLogic ? parseFieldCondition(f.condition_json) : null;
          const clonedFormula = keepLogic ? parseFieldFormula(f.formula_json) : null;
          const clonedValidation = effectiveType === 'text' ? parseFieldValidation(f.validation_json) : null;
          return [
            {
              row: {
                org_id: ctx.orgId,
                template_id: tpl.id,
                template_role_id: mappedRole.id,
                doc_index: targetDocIndex,
                field_key: f.field_key ?? null,
                field_type: effectiveType,
                page_number: f.page_number,
                x_norm: String(f.x_norm),
                y_norm: String(f.y_norm),
                w_norm: String(f.w_norm),
                h_norm: String(f.h_norm),
                label: f.label,
                required: isResetFormula ? false : f.required,
                font_size_pt: f.font_size_pt,
                options_json: serializeFieldOptionsForType(effectiveType, clonedOptions),
                condition_json: serializeFieldCondition(effectiveType, clonedCondition),
                formula_json: serializeFieldFormula(effectiveType, clonedFormula),
                validation_json: serializeFieldValidation(effectiveType, clonedValidation),
                created_at: ctx.now,
                updated_at: ctx.now,
              },
              logicNode: {
                fieldKey: f.field_key ?? null,
                fieldType: effectiveType,
                ownerId: mappedRole.id,
                routingOrder: mappedRole.routingOrder,
                condition: clonedCondition,
                formula: clonedFormula,
              },
            },
          ];
        });

        if (keepLogic && clonedTplFields.length > 0) {
          const logicCheck = validateSignFieldLogicGraph(
            clonedTplFields.map((item) => item.logicNode),
            { routingMode: sourceMeta.routingMode },
          );
          if (!logicCheck.ok) {
            throw new DomainError('SIGN_INVALID_FIELD', 422, logicCheck.errors[0] ?? 'Invalid field logic');
          }
        }

        if (clonedTplFields.length > 0) {
          await ctx.trx
            .insertInto('ludy_sign.template_field')
            .values(clonedTplFields.map((item) => item.row))
            .execute();
        }
      }

      const validApprovers = srcApprovers.filter((a) => activeWriterIds.has(a.approver_user_id));
      if (validApprovers.length > 0) {
        await ctx.trx
          .insertInto('ludy_sign.template_approver')
          .values(
            validApprovers.map((a, idx) => ({
              org_id: ctx.orgId,
              template_id: tpl.id,
              step_order:
                sourceMeta.approvalMode === 'sequential'
                  ? idx + 1
                  : Math.min(5, Math.max(1, a.step_order)),
              approver_user_id: a.approver_user_id,
              created_at: ctx.now,
              updated_at: ctx.now,
            })),
          )
          .execute();
      }
    } else if (sourceMeta.sourceEnvelopeId && input.copyRolesAndFields !== false) {
      const envSigners = await ctx.trx
        .selectFrom('ludy_sign.signer')
        .select([
          'id',
          'role_key',
          'user_id',
          'signer_role',
          'role_label',
          'routing_order',
          'delivery_mode',
          'require_email_otp',
          'created_at',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', sourceMeta.sourceEnvelopeId)
        .orderBy('routing_order', 'asc')
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .forShare()
        .execute();

      const signerToTemplateRoleId = new Map<string, string>();
      if (envSigners.length > 0) {
        const usedRoleKeys = new Set<string>(
          envSigners.flatMap((s) => (s.role_key ? [s.role_key] : [])),
        );
        let fallbackIdx = 1;
        const allocateFallbackKey = (): string => {
          while (usedRoleKeys.has(`r${fallbackIdx}`)) {
            fallbackIdx += 1;
          }
          const key = `r${fallbackIdx}`;
          usedRoleKeys.add(key);
          fallbackIdx += 1;
          return key;
        };
        const assignedKeys = new Set<string>();
        let insertedRoles: Array<{ id: string }>;
        try {
          insertedRoles = await ctx.trx
            .insertInto('ludy_sign.template_role')
            .values(
              envSigners.map((s) => {
                const roleKey =
                  s.role_key && !assignedKeys.has(s.role_key) ? s.role_key : allocateFallbackKey();
                assignedKeys.add(roleKey);
                return {
                  org_id: ctx.orgId,
                  template_id: tpl.id,
                  role_key: roleKey,
                  signer_role: s.signer_role,
                  role_label: s.role_label,
                  routing_order: s.routing_order,
                  delivery_mode: s.delivery_mode,
                  require_email_otp: s.require_email_otp,
                  fixed_user_id: s.signer_role === 'cc' ? null : (s.user_id ?? null),
                  created_at: ctx.now,
                  updated_at: ctx.now,
                };
              }),
            )
            .returning(['id'])
            .execute();
        } catch (err) {
          rethrowSignInvalidSigner(err);
        }
        envSigners.forEach((s, idx) => {
          const inserted = insertedRoles[idx];
          if (inserted) signerToTemplateRoleId.set(s.id, inserted.id);
        });

        const envFields = await ctx.trx
          .selectFrom('ludy_sign.field')
          .select([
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
            'font_size_pt',
            'options_json',
            'field_key',
            'condition_json',
            'formula_json',
            'validation_json',
          ])
          .where('org_id', '=', ctx.orgId)
          .where('envelope_id', '=', sourceMeta.sourceEnvelopeId)
          .orderBy('page_number', 'asc')
          .orderBy('id', 'asc')
          .forShare()
          .execute();

        const clonedFields = envFields.flatMap((f) => {
          const targetDocIndex =
            f.document_id !== null && envDocIdToDocIndex.size > 0
              ? envDocIdToDocIndex.get(f.document_id)
              : 1;
          if (!targetDocIndex) {
            return [];
          }
          const roleId = signerToTemplateRoleId.get(f.signer_id);
          if (!roleId) return [];
          const clonedOptions = parseFieldOptions(f.options_json);
          const clonedCondition = parseFieldCondition(f.condition_json);
          const clonedFormula = parseFieldFormula(f.formula_json);
          const clonedValidation = parseFieldValidation(f.validation_json);
          return [
            {
              org_id: ctx.orgId,
              template_id: tpl.id,
              template_role_id: roleId,
              doc_index: targetDocIndex,
              field_key: f.field_key ?? null,
              field_type: f.field_type,
              page_number: f.page_number,
              x_norm: String(f.x_norm),
              y_norm: String(f.y_norm),
              w_norm: String(f.w_norm),
              h_norm: String(f.h_norm),
              label: f.label,
              required: f.required,
              font_size_pt: f.font_size_pt,
              options_json: clonedOptions ? JSON.stringify(clonedOptions) : null,
              condition_json: clonedCondition ? JSON.stringify(clonedCondition) : null,
              formula_json: clonedFormula ? JSON.stringify(clonedFormula) : null,
              validation_json: serializeFieldValidation(f.field_type, clonedValidation),
              created_at: ctx.now,
              updated_at: ctx.now,
            },
          ];
        });
        if (clonedFields.length > 0) {
          await ctx.trx.insertInto('ludy_sign.template_field').values(clonedFields).execute();
        }
      }
    }

    const pendingInserted = insertedDocs.filter((d) => d.inspect_status === 'pending');
    if (pendingInserted.length > 0) {
      if (insertedDocs.length === 1) {
        await ctx.emit('sign.template.inspect_queued', { templateId: tpl.id });
      } else {
        for (const pd of pendingInserted) {
          await ctx.emit('sign.template.document_inspect_queued', {
            templateId: tpl.id,
            documentId: pd.id,
          });
        }
      }
    }
    ctx.audit({
      templateId: tpl.id,
      inspectStatus: sourceMeta.inspectStatus,
      status: tpl.status,
      documentCount: insertedDocs.length,
      ...(sourceMeta.sourceTemplateId
        ? {
            sourceTemplateId: sourceMeta.sourceTemplateId,
            copyFieldLogic: input.copyFieldLogic !== false,
          }
        : {}),
      ...(input.sourceDocxSha256 ? { sourceDocxSha256: input.sourceDocxSha256 } : {}),
    });
    return {
      templateId: tpl.id,
      status: tpl.status,
      inspectStatus: sourceMeta.inspectStatus,
      version: tpl.version,
    };
  },
});

const zTemplateInspectComplete = z.discriminatedUnion('outcome', [
  z.strictObject({
    templateId: zId,
    documentId: zId.optional(),
    outcome: z.literal('passed'),
    pageCount: z.number().int().min(1).max(SIGN_MAX_PAGES),
    pageDimensions: zSignInspectPageDimensions,
    detectedTags: zSignInspectDetectedTags,
  }),
  z.strictObject({
    templateId: zId,
    documentId: zId.optional(),
    outcome: z.literal('failed'),
    error: z.string().trim().min(1).max(500),
  }),
]);

const templateInspectComplete = defineCommand({
  name: 'sign.template.inspect_complete',
  input: zTemplateInspectComplete,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: templateTarget,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'template_document', [
      'inspect_status',
      'inspect_error',
      'page_count',
      'page_dimensions_json',
      'detected_tags_json',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'template', [
      'inspect_status',
      'inspect_error',
      'page_count',
      'page_dimensions_json',
      'detected_tags_json',
      'version',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input) => {
    assertSystemCommand(ctx);
    const row = await lockTemplate(ctx, input.templateId);
    if (row.status === 'archived') {
      return {
        templateId: row.id,
        inspectStatus: row.inspect_status,
        pageCount: row.page_count,
        version: row.version,
      };
    }

    const docQuery = ctx.trx
      .selectFrom('ludy_sign.template_document')
      .select(['id', 'doc_index', 'inspect_status', 'page_count'])
      .where('org_id', '=', ctx.orgId)
      .where('template_id', '=', row.id);
    const targetDoc = input.documentId
      ? await docQuery.where('id', '=', input.documentId).forUpdate().executeTakeFirst()
      : await docQuery.where('doc_index', '=', 1).forUpdate().executeTakeFirst();

    if (input.documentId && !targetDoc) {
      throw new DomainError('SIGN_DOCUMENT_NOT_FOUND', 404, 'Template document not found');
    }
    if (targetDoc ? targetDoc.inspect_status !== 'pending' : row.inspect_status !== 'pending') {
      return {
        templateId: row.id,
        ...(targetDoc ? { documentId: targetDoc.id } : {}),
        inspectStatus: targetDoc ? targetDoc.inspect_status : row.inspect_status,
        pageCount: targetDoc ? targetDoc.page_count : row.page_count,
        version: row.version,
      };
    }

    const nextVersion = row.version + 1;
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
      if (targetDoc) {
        const siblingDocs = await ctx.trx
          .selectFrom('ludy_sign.template_document')
          .select(['id', 'page_count'])
          .where('org_id', '=', ctx.orgId)
          .where('template_id', '=', row.id)
          .where('id', '!=', targetDoc.id)
          .forUpdate()
          .execute();
        const existingOtherPages = siblingDocs.reduce((acc, d) => acc + (d.page_count ?? 0), 0);
        if (existingOtherPages + input.pageCount > SIGN_MAX_PAGES) {
          const limitErr = `Total template pages (${existingOtherPages + input.pageCount}) exceed ${SIGN_MAX_PAGES} page limit`;
          await ctx.trx
            .updateTable('ludy_sign.template_document')
            .set({
              inspect_status: 'failed',
              inspect_error: limitErr,
              page_count: null,
              page_dimensions_json: null,
              detected_tags_json: null,
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', targetDoc.id)
            .execute();
          await ctx.trx
            .updateTable('ludy_sign.template')
            .set({ version: nextVersion, updated_at: ctx.now })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', row.id)
            .execute();
          ctx.audit({ templateId: row.id, documentId: targetDoc.id, inspectStatus: 'failed' });
          return { templateId: row.id, documentId: targetDoc.id, inspectStatus: 'failed' as const, pageCount: null, version: nextVersion };
        }

        await ctx.trx
          .updateTable('ludy_sign.template_document')
          .set({
            inspect_status: 'passed',
            inspect_error: null,
            page_count: input.pageCount,
            page_dimensions_json: JSON.stringify(input.pageDimensions),
            detected_tags_json: JSON.stringify(input.detectedTags),
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', targetDoc.id)
          .execute();
        await ctx.trx
          .updateTable('ludy_sign.template')
          .set({ version: nextVersion, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', row.id)
          .execute();
        ctx.audit({
          templateId: row.id,
          documentId: targetDoc.id,
          inspectStatus: 'passed',
          pageCount: input.pageCount,
          detectedTagCount: input.detectedTags.length,
        });
        return {
          templateId: row.id,
          documentId: targetDoc.id,
          inspectStatus: 'passed' as const,
          pageCount: input.pageCount,
          version: nextVersion,
        };
      }

      await ctx.trx
        .updateTable('ludy_sign.template')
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
      ctx.audit({
        templateId: row.id,
        inspectStatus: 'passed',
        pageCount: input.pageCount,
        detectedTagCount: input.detectedTags.length,
      });
      return { templateId: row.id, inspectStatus: 'passed' as const, pageCount: input.pageCount, version: nextVersion };
    }

    if (targetDoc) {
      await ctx.trx
        .updateTable('ludy_sign.template_document')
        .set({
          inspect_status: 'failed',
          inspect_error: input.error,
          page_count: null,
          page_dimensions_json: null,
          detected_tags_json: null,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', targetDoc.id)
        .execute();
      await ctx.trx
        .updateTable('ludy_sign.template')
        .set({ version: nextVersion, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.id)
        .execute();
      ctx.audit({ templateId: row.id, documentId: targetDoc.id, inspectStatus: 'failed' });
      return { templateId: row.id, documentId: targetDoc.id, inspectStatus: 'failed' as const, pageCount: null, version: nextVersion };
    }

    await ctx.trx
      .updateTable('ludy_sign.template')
      .set({
        inspect_status: 'failed',
        inspect_error: input.error,
        page_count: null,
        page_dimensions_json: null,
        detected_tags_json: null,
        version: nextVersion,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();
    ctx.audit({ templateId: row.id, inspectStatus: 'failed' });
    return { templateId: row.id, inspectStatus: 'failed' as const, pageCount: null, version: nextVersion };
  },
});

const templateUpdate = defineCommand({
  name: 'sign.template.update',
  input: zSignTemplateUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: SIGN_WRITERS,
  target: templateTarget,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'template', [
      'title',
      'description',
      'routing_mode',
      'allow_delegation',
      'subject',
      'message',
      'expires_in_hours',
      'source_file_id',
      'source_storage_key',
      'source_generation',
      'source_sha256',
      'source_docx_file_id',
      'source_docx_storage_key',
      'source_docx_generation',
      'source_docx_sha256',
      'merge_variables_json',
      'starter_config_json',
      'inspect_status',
      'inspect_error',
      'page_count',
      'page_dimensions_json',
      'detected_tags_json',
      'status',
      'version',
      'updated_at',
    ]),
    TEMPLATE_DOCUMENT_WRITE,
    TEMPLATE_DIRECT_LINK_WRITE,
    SIGNING_OTP_INVALIDATE_WRITE,
  ],
  handler: async (ctx, input) => {
    userIdOf(ctx);
    const row = await lockTemplate(ctx, input.templateId);
    assertTemplateEditable(row.status);

    let sourcePatch: {
      source_file_id?: string;
      source_storage_key?: string;
      source_generation?: string;
      source_sha256?: string;
      inspect_status?: 'pending' | 'passed';
      inspect_error?: string | null;
      page_count?: number | null;
      page_dimensions_json?: string | null;
      detected_tags_json?: string | null;
      source_docx_file_id?: string | null;
      source_docx_storage_key?: string | null;
      source_docx_generation?: string | null;
      source_docx_sha256?: string | null;
      merge_variables_json?: string;
    } = {};
    let shouldEmitInspect = false;
    let effectiveInspectStatus = row.inspect_status;
    let nextPdfSha256 = row.source_sha256;

    const existingDocs = await ctx.trx
      .selectFrom('ludy_sign.template_document as td')
      .leftJoin('ludy_kernel.file as f', (join) =>
        join.onRef('f.org_id', '=', 'td.org_id').onRef('f.id', '=', 'td.file_id'),
      )
      .select([
        'td.id',
        'td.doc_index',
        'td.file_id',
        'td.merge_variables_json',
        'td.inspect_status',
        'td.page_count',
        'f.size_bytes',
      ])
      .where('td.org_id', '=', ctx.orgId)
      .where('td.template_id', '=', row.id)
      .orderBy('td.doc_index', 'asc')
      .forUpdate('td')
      .execute();
    const doc1 = existingDocs.find((d) => d.doc_index === 1);
    const siblingDocs = existingDocs.filter((d) => d.doc_index !== 1);

    if (input.sourceFileId) {
      const file = await requireSignSourceFile(ctx, input.sourceFileId);
      await assertNonConfidentialTemplateFile(
        ctx,
        file.id,
        'Confidential HR contract or meeting minutes documents cannot be used in organization-wide templates',
      );
      if (siblingDocs.length > 0) {
        const siblingBytes = siblingDocs.reduce((acc, s) => acc + Number(s.size_bytes ?? 0), 0);
        if (file.sizeBytes + siblingBytes > EXTRACT_LIMITS.maxFileBytes) {
          throw new DomainError(
            'SIGN_PACKET_SIZE_LIMIT',
            422,
            'Total PDF size across template documents exceeds 25 MiB limit',
          );
        }
      }
      const reused = await findPassedInspectForFile(ctx, file);
      if (reused && siblingDocs.length > 0) {
        const sibPages = siblingDocs.reduce((acc, s) => acc + (s.page_count ?? 0), 0);
        if (sibPages + reused.pageCount > SIGN_MAX_PAGES) {
          throw new DomainError(
            'SIGN_PAGE_LIMIT_EXCEEDED',
            422,
            `Total template pages (${sibPages + reused.pageCount}) exceed ${SIGN_MAX_PAGES} page limit`,
          );
        }
      }
      effectiveInspectStatus = reused ? 'passed' : 'pending';
      if (siblingDocs.some((s) => s.inspect_status === 'pending')) {
        effectiveInspectStatus = 'pending';
      } else if (siblingDocs.some((s) => s.inspect_status === 'failed')) {
        effectiveInspectStatus = 'failed';
      }
      nextPdfSha256 = file.sha256;
      sourcePatch = {
        source_file_id: file.id,
        source_storage_key: file.storage_key,
        source_generation: file.generation,
        source_sha256: file.sha256,
        inspect_status: reused ? 'passed' : 'pending',
        inspect_error: null,
        page_count: reused ? reused.pageCount : null,
        page_dimensions_json:
          reused && reused.pageDimensionsJson !== null && reused.pageDimensionsJson !== undefined
            ? JSON.stringify(reused.pageDimensionsJson)
            : null,
        detected_tags_json:
          reused && reused.detectedTagsJson !== null && reused.detectedTagsJson !== undefined
            ? typeof reused.detectedTagsJson === 'string'
              ? reused.detectedTagsJson
              : JSON.stringify(reused.detectedTagsJson)
            : null,
      };
      if (!reused) {
        shouldEmitInspect = true;
      }
    }

    if (input.sourceDocxSha256 !== undefined || input.sourceDocxFileId !== undefined) {
      const docxMeta = await resolveVerifiedSourceDocxMeta(ctx, {
        sourceDocxSha256: input.sourceDocxSha256,
        sourceDocxFileId: input.sourceDocxFileId,
        pdfSha256: nextPdfSha256,
      });
      assertTemplateMergeVarUnionWithinLimit([
        docxMeta.mergeVariables,
        ...siblingDocs.map((s) => parseMergeVariables(s.merge_variables_json)),
      ]);
      sourcePatch = {
        ...sourcePatch,
        source_docx_file_id: docxMeta.fileId,
        source_docx_storage_key: docxMeta.storageKey,
        source_docx_generation: docxMeta.generation,
        source_docx_sha256: docxMeta.sha256,
        merge_variables_json: JSON.stringify(docxMeta.mergeVariables),
      };
      if (docxMeta.mergeVariables.length > 0) {
        await sql`SELECT ludy_sign.template_direct_link_revoke_for_template(${row.id}::uuid)`.execute(ctx.trx);
      }
    } else if (input.sourceFileId) {
      sourcePatch = {
        ...sourcePatch,
        source_docx_file_id: null,
        source_docx_storage_key: null,
        source_docx_generation: null,
        source_docx_sha256: null,
        merge_variables_json: '[]',
      };
    }

    if (input.status === 'active' && effectiveInspectStatus !== 'passed') {
      throw new DomainError('SIGN_TEMPLATE_NOT_INSPECTED', 409, 'Source PDF must pass inspection before template becomes active');
    }
    if (input.status === 'draft' && row.status === 'active') {
      await sql`SELECT ludy_sign.template_direct_link_revoke_for_template(${row.id}::uuid)`.execute(ctx.trx);
    }

    const nextVersion = row.version + 1;
    const nextStatus = input.status ?? row.status;
    const hasDoc1Patch = Object.keys(sourcePatch).length > 0;
    if (hasDoc1Patch && doc1) {
      await ctx.trx
        .updateTable('ludy_sign.template_document')
        .set({
          ...(sourcePatch.source_file_id !== undefined ? { file_id: sourcePatch.source_file_id } : {}),
          ...(sourcePatch.source_storage_key !== undefined ? { storage_key: sourcePatch.source_storage_key } : {}),
          ...(sourcePatch.source_generation !== undefined ? { generation: sourcePatch.source_generation } : {}),
          ...(sourcePatch.source_sha256 !== undefined ? { source_sha256: sourcePatch.source_sha256 } : {}),
          ...(sourcePatch.inspect_status !== undefined ? { inspect_status: sourcePatch.inspect_status } : {}),
          ...(sourcePatch.inspect_error !== undefined ? { inspect_error: sourcePatch.inspect_error } : {}),
          ...(sourcePatch.page_count !== undefined ? { page_count: sourcePatch.page_count } : {}),
          ...(sourcePatch.page_dimensions_json !== undefined ? { page_dimensions_json: sourcePatch.page_dimensions_json } : {}),
          ...(sourcePatch.detected_tags_json !== undefined ? { detected_tags_json: sourcePatch.detected_tags_json } : {}),
          ...(sourcePatch.source_docx_file_id !== undefined ? { source_docx_file_id: sourcePatch.source_docx_file_id } : {}),
          ...(sourcePatch.source_docx_storage_key !== undefined ? { source_docx_storage_key: sourcePatch.source_docx_storage_key } : {}),
          ...(sourcePatch.source_docx_generation !== undefined ? { source_docx_generation: sourcePatch.source_docx_generation } : {}),
          ...(sourcePatch.source_docx_sha256 !== undefined ? { source_docx_sha256: sourcePatch.source_docx_sha256 } : {}),
          ...(sourcePatch.merge_variables_json !== undefined ? { merge_variables_json: sourcePatch.merge_variables_json } : {}),
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', doc1.id)
        .execute();
    }

    await ctx.trx
      .updateTable('ludy_sign.template')
      .set({
        title: input.title ?? row.title,
        description: input.description === undefined ? row.description : input.description,
        routing_mode: input.routingMode ?? row.routing_mode,
        allow_delegation: input.allowDelegation ?? row.allow_delegation,
        subject: input.subject === undefined ? row.subject : input.subject,
        message: input.message === undefined ? row.message : input.message,
        expires_in_hours: input.expiresInHours === undefined ? row.expires_in_hours : input.expiresInHours,
        ...(input.starterConfig !== undefined
          ? {
              starter_config_json:
                input.starterConfig === null
                  ? null
                  : JSON.stringify(sanitizeStarterConfigForWrite(input.starterConfig)),
            }
          : {}),
        status: nextStatus,
        version: nextVersion,
        updated_at: ctx.now,
        ...(hasDoc1Patch && !doc1 ? sourcePatch : {}),
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    if (shouldEmitInspect) {
      if (doc1 && existingDocs.length > 1) {
        await ctx.emit('sign.template.document_inspect_queued', {
          templateId: row.id,
          documentId: doc1.id,
        });
      } else {
        await ctx.emit('sign.template.inspect_queued', { templateId: row.id });
      }
    }

    ctx.audit({ templateId: row.id, status: nextStatus, version: nextVersion });
    return { templateId: row.id, status: nextStatus, version: nextVersion };
  },
});

const templateRolesSet = defineCommand({
  name: 'sign.template.roles_set',
  input: zSignTemplateRolesSetInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: SIGN_WRITERS,
  target: templateTarget,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'template_role', [
      'org_id',
      'template_id',
      'role_key',
      'signer_role',
      'role_label',
      'routing_order',
      'delivery_mode',
      'require_email_otp',
      'fixed_user_id',
      'created_at',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'template_field', ['id']),
    tableWrite(signManifest.tables, 'ludy_sign', 'template', ['routing_mode', 'version', 'updated_at']),
    TEMPLATE_DIRECT_LINK_WRITE,
    SIGNING_OTP_INVALIDATE_WRITE,
  ],
  handler: async (ctx, input) => {
    userIdOf(ctx);
    const row = await lockTemplate(ctx, input.templateId);
    assertTemplateEditable(row.status);

    const seenKeys = new Set<string>();
    const seenIds = new Set<string>();
    const fixedUserIds = new Set<string>();
    for (const r of input.roles) {
      if (seenKeys.has(r.roleKey)) {
        throw new DomainError('SIGN_DUPLICATE_ROLE_KEY', 422, `Duplicate roleKey ${r.roleKey}`);
      }
      if (r.signerRole === 'cc' && r.requireEmailOtp) {
        throw new DomainError('SIGN_INVALID_SIGNER', 422, 'CC recipients cannot require email OTP');
      }
      if (r.signerRole === 'cc' && r.fixedUserId) {
        throw new DomainError('SIGN_INVALID_SIGNER', 422, 'CC recipients cannot be assigned a fixed internal countersigner');
      }
      if (r.fixedUserId) {
        fixedUserIds.add(r.fixedUserId);
      }
      seenKeys.add(r.roleKey);
      if (r.id) {
        if (seenIds.has(r.id)) throw new DomainError('SIGN_DUPLICATE_ROLE_ID', 422, `Duplicate role id ${r.id}`);
        seenIds.add(r.id);
      }
    }

    if (fixedUserIds.size > 0) {
      const members = await ctx.trx
        .selectFrom('ludy_kernel.tenant_member')
        .select(['user_id'])
        .where('org_id', '=', ctx.orgId)
        .where('user_id', 'in', Array.from(fixedUserIds))
        .where('role', 'in', ['owner', 'admin', 'member'])
        .execute();
      const validSet = new Set(members.map((m) => m.user_id));
      for (const uid of fixedUserIds) {
        if (!validSet.has(uid)) {
          throw new DomainError(
            'SIGN_INVALID_SIGNER',
            422,
            'Assigned internal countersigner must be an active organization writer',
          );
        }
      }
    }

    const existingRoles = await ctx.trx
      .selectFrom('ludy_sign.template_role')
      .select(['id', 'role_key', 'signer_role'])
      .where('org_id', '=', ctx.orgId)
      .where('template_id', '=', row.id)
      .forUpdate()
      .execute();

    const fieldCountsByRole = new Map<string, number>();
    const existingFields = await ctx.trx
      .selectFrom('ludy_sign.template_field')
      .select(['template_role_id'])
      .where('org_id', '=', ctx.orgId)
      .where('template_id', '=', row.id)
      .forUpdate()
      .execute();
    for (const f of existingFields) {
      fieldCountsByRole.set(f.template_role_id, (fieldCountsByRole.get(f.template_role_id) ?? 0) + 1);
    }

    const existingById = new Map(existingRoles.map((r) => [r.id, r]));
    const existingByKey = new Map(existingRoles.map((r) => [r.role_key, r]));

    const matchedExistingIds = new Set<string>();
    type RoleOp =
      | { kind: 'update'; existingId: string; role: (typeof input.roles)[number] }
      | { kind: 'insert'; role: (typeof input.roles)[number] };
    const byIdMatch = new Map<number, RoleOp>();

    // Match explicit ids across all entries before falling back to roleKey so key renames or swaps do not collide.
    input.roles.forEach((r, idx) => {
      if (!r.id) return;
      const matched = existingById.get(r.id);
      if (matched && !matchedExistingIds.has(matched.id)) {
        matchedExistingIds.add(matched.id);
        byIdMatch.set(idx, { kind: 'update', existingId: matched.id, role: r });
      }
    });

    const operations: RoleOp[] = input.roles.map((r, idx) => {
      const explicit = byIdMatch.get(idx);
      if (explicit) return explicit;
      const matched = existingByKey.get(r.roleKey);
      if (matched && !matchedExistingIds.has(matched.id)) {
        matchedExistingIds.add(matched.id);
        return { kind: 'update', existingId: matched.id, role: r };
      }
      return { kind: 'insert', role: r };
    });

    for (const op of operations) {
      if (op.kind === 'update' && op.role.signerRole === 'cc' && (fieldCountsByRole.get(op.existingId) ?? 0) > 0) {
        throw new DomainError('SIGN_INVALID_FIELD', 422, `Role ${op.role.roleKey} has placed fields and cannot become CC`);
      }
    }

    const toDeleteIds = existingRoles.filter((r) => !matchedExistingIds.has(r.id)).map((r) => r.id);
    if (toDeleteIds.length > 0) {
      await ctx.trx
        .deleteFrom('ludy_sign.template_field')
        .where('org_id', '=', ctx.orgId)
        .where('template_id', '=', row.id)
        .where('template_role_id', 'in', toDeleteIds)
        .execute();
      await ctx.trx
        .deleteFrom('ludy_sign.template_role')
        .where('org_id', '=', ctx.orgId)
        .where('template_id', '=', row.id)
        .where('id', 'in', toDeleteIds)
        .execute();
    }

    // Two-phase batched update avoids UNIQUE(template_id, role_key) collision and transient duplicate routing_order triggers.
    const survivingUpdates = operations.filter((op): op is { kind: 'update'; existingId: string; role: (typeof input.roles)[number] } => op.kind === 'update');
    if (survivingUpdates.length > 0) {
      const swapRowsJson = JSON.stringify(
        survivingUpdates.map((op) => ({
          id: op.existingId,
          role_key: `swap-${op.existingId.replace(/-/g, '')}`,
        })),
      );
      await sql`
        UPDATE ludy_sign.template_role AS r
        SET role_key = u.role_key,
            updated_at = ${ctx.now}::timestamptz
        FROM pg_catalog.jsonb_to_recordset(${swapRowsJson}::jsonb) AS u(
          id uuid,
          role_key text
        )
        WHERE r.org_id = ${ctx.orgId}::uuid
          AND r.template_id = ${row.id}::uuid
          AND r.id = u.id
      `.execute(ctx.trx);

      const finalRowsJson = JSON.stringify(
        survivingUpdates.map((op) => ({
          id: op.existingId,
          role_key: op.role.roleKey,
          signer_role: op.role.signerRole,
          role_label: op.role.roleLabel,
          routing_order: op.role.routingOrder,
          delivery_mode: op.role.deliveryMode,
          require_email_otp: op.role.requireEmailOtp,
          fixed_user_id: op.role.signerRole === 'cc' ? null : (op.role.fixedUserId ?? null),
        })),
      );
      try {
        await sql`
          UPDATE ludy_sign.template_role AS r
          SET role_key = u.role_key,
              signer_role = u.signer_role,
              role_label = u.role_label,
              routing_order = u.routing_order,
              delivery_mode = u.delivery_mode,
              require_email_otp = u.require_email_otp,
              fixed_user_id = u.fixed_user_id,
              updated_at = ${ctx.now}::timestamptz
          FROM pg_catalog.jsonb_to_recordset(${finalRowsJson}::jsonb) AS u(
            id uuid,
            role_key text,
            signer_role text,
            role_label text,
            routing_order integer,
            delivery_mode text,
            require_email_otp boolean,
            fixed_user_id uuid
          )
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.template_id = ${row.id}::uuid
            AND r.id = u.id
        `.execute(ctx.trx);
      } catch (err) {
        rethrowSignInvalidSigner(err);
      }
    }

    const inserts = operations.filter((op): op is { kind: 'insert'; role: (typeof input.roles)[number] } => op.kind === 'insert');
    if (inserts.length > 0) {
      try {
        await ctx.trx
          .insertInto('ludy_sign.template_role')
          .values(
            inserts.map((op) => ({
              org_id: ctx.orgId,
              template_id: row.id,
              role_key: op.role.roleKey,
              signer_role: op.role.signerRole,
              role_label: op.role.roleLabel,
              routing_order: op.role.routingOrder,
              delivery_mode: op.role.deliveryMode,
              require_email_otp: op.role.requireEmailOtp,
              fixed_user_id: op.role.signerRole === 'cc' ? null : (op.role.fixedUserId ?? null),
              created_at: ctx.now,
              updated_at: ctx.now,
            })),
          )
          .execute();
      } catch (err) {
        rethrowSignInvalidSigner(err);
      }
    }

    const effectiveRoutingMode = input.routingMode ?? row.routing_mode;
    const savedRoles = await loadTemplateRoles(ctx, row.id);
    const shape = validateDirectLinkRoleShape(effectiveRoutingMode, savedRoles);
    if (!shape.valid) {
      await sql`SELECT ludy_sign.template_direct_link_revoke_for_template(${row.id}::uuid)`.execute(ctx.trx);
    }

    const nextVersion = row.version + 1;
    await ctx.trx
      .updateTable('ludy_sign.template')
      .set({
        ...(input.routingMode !== undefined ? { routing_mode: input.routingMode } : {}),
        version: nextVersion,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    ctx.audit({
      templateId: row.id,
      roleCount: savedRoles.length,
      routingMode: effectiveRoutingMode,
      version: nextVersion,
    });
    return {
      templateId: row.id,
      version: nextVersion,
      roles: savedRoles.map((r) => ({
        id: r.id,
        roleKey: r.role_key,
        signerRole: r.signer_role,
        roleLabel: r.role_label,
        routingOrder: r.routing_order,
        deliveryMode: r.delivery_mode,
        requireEmailOtp: r.require_email_otp,
        fixedUserId: r.fixed_user_id ?? null,
      })),
    };
  },
});

const templateFieldsSet = defineCommand({
  name: 'sign.template.fields_set',
  input: zSignTemplateFieldsSetInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: SIGN_WRITERS,
  target: templateTarget,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'template_field', [
      'org_id',
      'template_id',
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
      'created_at',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'template', ['version', 'updated_at']),
  ],
  handler: async (ctx, input) => {
    userIdOf(ctx);
    const row = await lockTemplate(ctx, input.templateId);
    assertTemplateEditable(row.status);
    if (row.inspect_status === 'failed') {
      throw new DomainError('SIGN_INSPECT_FAILED', 409, 'Cannot place fields on a template whose PDF inspection failed');
    }

    const docRows = await ctx.trx
      .selectFrom('ludy_sign.template_document')
      .select(['doc_index', 'inspect_status', 'page_count'])
      .where('org_id', '=', ctx.orgId)
      .where('template_id', '=', row.id)
      .orderBy('doc_index', 'asc')
      .forShare()
      .execute();
    const docCount = docRows.length > 0 ? docRows.length : 1;
    const docByIndex = new Map(docRows.map((d) => [d.doc_index, d]));

    const roles = await ctx.trx
      .selectFrom('ludy_sign.template_role')
      .select(['id', 'role_key', 'signer_role', 'routing_order'])
      .where('org_id', '=', ctx.orgId)
      .where('template_id', '=', row.id)
      .forShare()
      .execute();
    const roleById = new Map(roles.map((r) => [r.id, r]));
    const roleByKey = new Map(roles.map((r) => [r.role_key, r]));

    const normalized = input.fields.map((f) => {
      let targetRole: (typeof roles)[number];
      if (f.templateRoleId) {
        const byId = roleById.get(f.templateRoleId);
        if (!byId) {
          throw new DomainError('SIGN_ROLE_NOT_FOUND', 422, `Template role ${f.templateRoleId} not found`);
        }
        if (f.roleKey && byId.role_key !== f.roleKey) {
          throw new DomainError('SIGN_INVALID_FIELD', 422, 'templateRoleId and roleKey point to different template roles');
        }
        targetRole = byId;
      } else {
        const byKey = f.roleKey ? roleByKey.get(f.roleKey) : undefined;
        if (!byKey) {
          throw new DomainError('SIGN_ROLE_NOT_FOUND', 422, `Template role ${f.roleKey ?? 'unknown'} not found`);
        }
        targetRole = byKey;
      }
      if (targetRole.signer_role === 'cc') {
        throw new DomainError('SIGN_INVALID_FIELD', 422, 'Fields cannot be assigned to CC template roles');
      }
      const docIndex = f.docIndex ?? 1;
      if (docIndex < 1 || docIndex > docCount) {
        throw new DomainError(
          'SIGN_INVALID_FIELD',
          422,
          `Field docIndex ${docIndex} is outside template document range 1..${docCount}`,
        );
      }
      const targetDoc = docByIndex.get(docIndex);
      if (targetDoc?.inspect_status === 'failed') {
        throw new DomainError('SIGN_INSPECT_FAILED', 409, 'Cannot place fields on a document whose PDF inspection failed');
      }
      const docPageCount = docRows.length > 0 ? (targetDoc?.page_count ?? null) : row.page_count;
      const box = normalizeNormalizedFieldBoxes([f], docPageCount)[0]!;
      return { ...box, resolvedRoleId: targetRole.id, resolvedRoutingOrder: targetRole.routing_order, docIndex };
    });

    const logicCheck = validateSignFieldLogicGraph(
      normalized.map((f) => ({
        fieldKey: f.fieldKey ?? null,
        fieldType: f.fieldType,
        ownerId: f.resolvedRoleId,
        routingOrder: f.resolvedRoutingOrder,
        condition: f.condition ?? null,
        formula: f.formula ?? null,
      })),
      { routingMode: row.routing_mode },
    );
    if (!logicCheck.ok) {
      throw new DomainError('SIGN_INVALID_FIELD', 422, logicCheck.errors[0] ?? 'Invalid field logic');
    }

    await ctx.trx
      .deleteFrom('ludy_sign.template_field')
      .where('org_id', '=', ctx.orgId)
      .where('template_id', '=', row.id)
      .execute();

    if (normalized.length > 0) {
      await ctx.trx
        .insertInto('ludy_sign.template_field')
        .values(
          normalized.map((f) => ({
            org_id: ctx.orgId,
            template_id: row.id,
            template_role_id: f.resolvedRoleId,
            doc_index: f.docIndex,
            field_key: f.fieldKey ?? null,
            field_type: f.fieldType,
            page_number: f.pageNumber,
            x_norm: f.xStr,
            y_norm: f.yStr,
            w_norm: f.wStr,
            h_norm: f.hStr,
            label: f.label ?? null,
            required: f.required,
            font_size_pt: f.fontSizePt ?? null,
            options_json: serializeFieldOptionsForType(f.fieldType, f.options),
            condition_json: serializeFieldCondition(f.fieldType, f.condition),
            formula_json: serializeFieldFormula(f.fieldType, f.formula),
            validation_json: serializeFieldValidation(f.fieldType, f.validation),
            created_at: ctx.now,
            updated_at: ctx.now,
          })),
        )
        .execute();
    }

    const nextVersion = row.version + 1;
    await ctx.trx
      .updateTable('ludy_sign.template')
      .set({ version: nextVersion, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    ctx.audit({ templateId: row.id, fieldCount: normalized.length, version: nextVersion });
    return { templateId: row.id, fieldCount: normalized.length, version: nextVersion };
  },
});

const templateDocumentAdd = defineCommand({
  name: 'sign.template.document.add',
  input: zSignTemplateDocumentAddInput.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'internal',
  access: SIGN_WRITERS,
  target: templateTarget,
  writes: [
    TEMPLATE_DOCUMENT_WRITE,
    tableWrite(signManifest.tables, 'ludy_sign', 'template', [
      'inspect_status',
      'inspect_error',
      'page_count',
      'page_dimensions_json',
      'merge_variables_json',
      'version',
      'updated_at',
    ]),
    TEMPLATE_DIRECT_LINK_WRITE,
  ],
  handler: async (ctx, input) => {
    userIdOf(ctx);
    const row = await lockTemplate(ctx, input.templateId);
    assertTemplateEditable(row.status);

    const file = await requireSignSourceFile(ctx, input.sourceFileId);
    await assertNonConfidentialTemplateFile(
      ctx,
      file.id,
      'Confidential HR contract or meeting minutes documents cannot be added to organization-wide templates',
    );

    const docxMeta = await resolveVerifiedSourceDocxMeta(ctx, {
      sourceDocxSha256: input.sourceDocxSha256,
      sourceDocxFileId: input.sourceDocxFileId,
      pdfSha256: file.sha256,
    });

    const existingDocs = await ctx.trx
      .selectFrom('ludy_sign.template_document as td')
      .innerJoin('ludy_kernel.file as f', (join) =>
        join.onRef('f.org_id', '=', 'td.org_id').onRef('f.id', '=', 'td.file_id'),
      )
      .select(['td.id', 'td.doc_index', 'td.file_id', 'td.merge_variables_json', 'td.page_count', 'f.size_bytes'])
      .where('td.org_id', '=', ctx.orgId)
      .where('td.template_id', '=', row.id)
      .orderBy('td.doc_index', 'asc')
      .orderBy('td.id', 'asc')
      .forUpdate('td')
      .execute();

    if (docxMeta.mergeVariables.length > 0) {
      const existingVarLists =
        existingDocs.length > 0
          ? existingDocs.map((d) => parseMergeVariables(d.merge_variables_json))
          : [parseMergeVariables(row.merge_variables_json)];
      assertTemplateMergeVarUnionWithinLimit([...existingVarLists, docxMeta.mergeVariables]);
    }

    const reused = await findPassedInspectForFile(ctx, file);

    let nextIndex: number;
    if (existingDocs.length === 0) {
      const baseFile = await ctx.trx
        .selectFrom('ludy_kernel.file')
        .select(['size_bytes'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.source_file_id)
        .executeTakeFirst();
      const baseBytes = baseFile ? Number(baseFile.size_bytes) : 0;
      if (baseBytes + file.sizeBytes > EXTRACT_LIMITS.maxFileBytes) {
        throw new DomainError(
          'SIGN_PACKET_SIZE_LIMIT',
          422,
          'Total PDF size across template documents exceeds 25 MiB limit',
        );
      }
      if ((row.page_count ?? 0) + (reused?.pageCount ?? 0) > SIGN_MAX_PAGES) {
        throw new DomainError(
          'SIGN_PAGE_LIMIT_EXCEEDED',
          422,
          `Total template pages exceed ${SIGN_MAX_PAGES} page limit`,
        );
      }

      await ctx.trx
        .insertInto('ludy_sign.template_document')
        .values({
          org_id: ctx.orgId,
          template_id: row.id,
          doc_index: 1,
          title: row.title,
          file_id: row.source_file_id,
          storage_key: row.source_storage_key,
          generation: row.source_generation,
          source_sha256: row.source_sha256,
          source_docx_file_id: row.source_docx_file_id,
          source_docx_storage_key: row.source_docx_storage_key,
          source_docx_generation: row.source_docx_generation,
          source_docx_sha256: row.source_docx_sha256,
          merge_variables_json: JSON.stringify(parseMergeVariables(row.merge_variables_json)),
          inspect_status: row.inspect_status,
          inspect_error: row.inspect_error,
          page_count: row.page_count,
          page_dimensions_json:
            row.page_dimensions_json === null ? null : JSON.stringify(row.page_dimensions_json),
          detected_tags_json:
            row.detected_tags_json === null ? null : JSON.stringify(row.detected_tags_json),
          created_at: row.created_at,
          updated_at: ctx.now,
        })
        .execute();
      nextIndex = 2;
    } else {
      if (existingDocs.length >= SIGN_MAX_PACKET_DOCS) {
        throw new DomainError(
          'SIGN_PACKET_DOC_LIMIT',
          422,
          `A template bundle can contain at most ${SIGN_MAX_PACKET_DOCS} documents`,
        );
      }
      const existingBytes = existingDocs.reduce((acc, doc) => acc + Number(doc.size_bytes), 0);
      if (existingBytes + file.sizeBytes > EXTRACT_LIMITS.maxFileBytes) {
        throw new DomainError(
          'SIGN_PACKET_SIZE_LIMIT',
          422,
          'Total PDF size across template documents exceeds 25 MiB limit',
        );
      }
      const existingPages = existingDocs.reduce((acc, d) => acc + (d.page_count ?? 0), 0);
      if (existingPages + (reused?.pageCount ?? 0) > SIGN_MAX_PAGES) {
        throw new DomainError(
          'SIGN_PAGE_LIMIT_EXCEEDED',
          422,
          `Total template pages exceed ${SIGN_MAX_PAGES} page limit`,
        );
      }
      nextIndex = existingDocs.length + 1;
    }

    const docTitle = cleanDocumentTitle(input.title, file.filename);
    const inserted = await ctx.trx
      .insertInto('ludy_sign.template_document')
      .values({
        org_id: ctx.orgId,
        template_id: row.id,
        doc_index: nextIndex,
        title: docTitle,
        file_id: file.id,
        storage_key: file.storage_key,
        generation: file.generation,
        source_sha256: file.sha256,
        source_docx_file_id: docxMeta.fileId,
        source_docx_storage_key: docxMeta.storageKey,
        source_docx_generation: docxMeta.generation,
        source_docx_sha256: docxMeta.sha256,
        merge_variables_json: JSON.stringify(docxMeta.mergeVariables),
        inspect_status: reused ? 'passed' : 'pending',
        inspect_error: null,
        page_count: reused ? reused.pageCount : null,
        page_dimensions_json:
          reused && reused.pageDimensionsJson !== null && reused.pageDimensionsJson !== undefined
            ? JSON.stringify(reused.pageDimensionsJson)
            : null,
        detected_tags_json:
          reused && reused.detectedTagsJson !== null && reused.detectedTagsJson !== undefined
            ? typeof reused.detectedTagsJson === 'string'
              ? reused.detectedTagsJson
              : JSON.stringify(reused.detectedTagsJson)
            : null,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id', 'doc_index', 'inspect_status'])
      .executeTakeFirstOrThrow();

    const nextVersion = row.version + 1;
    await ctx.trx
      .updateTable('ludy_sign.template')
      .set({ version: nextVersion, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    if (inserted.inspect_status === 'pending') {
      await ctx.emit('sign.template.document_inspect_queued', {
        templateId: row.id,
        documentId: inserted.id,
      });
    }

    ctx.audit({
      templateId: row.id,
      documentId: inserted.id,
      docIndex: inserted.doc_index,
      fileId: file.id,
      ...(input.sourceDocxSha256 ? { sourceDocxSha256: input.sourceDocxSha256 } : {}),
    });

    return {
      templateId: row.id,
      documentId: inserted.id,
      docIndex: inserted.doc_index,
      version: nextVersion,
    };
  },
});

const templateDocumentRemove = defineCommand({
  name: 'sign.template.document.remove',
  input: zSignTemplateDocumentRemoveInput.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'internal',
  access: SIGN_WRITERS,
  target: templateTarget,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'template_field', ['id', 'doc_index', 'updated_at']),
    tableWrite(signManifest.tables, 'ludy_sign', 'template_document', ['id', 'doc_index', 'updated_at']),
    tableWrite(signManifest.tables, 'ludy_sign', 'template', [
      'source_file_id',
      'source_storage_key',
      'source_generation',
      'source_sha256',
      'source_docx_file_id',
      'source_docx_storage_key',
      'source_docx_generation',
      'source_docx_sha256',
      'merge_variables_json',
      'inspect_status',
      'inspect_error',
      'page_count',
      'page_dimensions_json',
      'detected_tags_json',
      'version',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input) => {
    userIdOf(ctx);
    const row = await lockTemplate(ctx, input.templateId);
    assertTemplateEditable(row.status);

    const existingDocs = await ctx.trx
      .selectFrom('ludy_sign.template_document')
      .select(['id', 'doc_index'])
      .where('org_id', '=', ctx.orgId)
      .where('template_id', '=', row.id)
      .orderBy('doc_index', 'asc')
      .orderBy('id', 'asc')
      .forUpdate()
      .execute();

    const target = existingDocs.find((d) => d.id === input.documentId);
    if (!target) {
      throw new DomainError('SIGN_DOCUMENT_NOT_FOUND', 404, 'Template document not found');
    }
    if (existingDocs.length <= 1) {
      throw new DomainError('SIGN_PACKET_MIN_DOCS', 409, 'A template bundle must keep at least 1 document');
    }

    await ctx.trx
      .deleteFrom('ludy_sign.template_field')
      .where('org_id', '=', ctx.orgId)
      .where('template_id', '=', row.id)
      .where('doc_index', '=', target.doc_index)
      .execute();

    await ctx.trx
      .deleteFrom('ludy_sign.template_document')
      .where('org_id', '=', ctx.orgId)
      .where('template_id', '=', row.id)
      .where('id', '=', target.id)
      .execute();

    const remaining = existingDocs.filter((d) => d.id !== target.id);
    await sql`SET CONSTRAINTS ludy_sign.template_document_template_index_uq DEFERRED`.execute(ctx.trx);
    for (let idx = 0; idx < remaining.length; idx++) {
      const doc = remaining[idx]!;
      const desiredIndex = idx + 1;
      if (doc.doc_index !== desiredIndex) {
        await ctx.trx
          .updateTable('ludy_sign.template_document')
          .set({ doc_index: desiredIndex, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', doc.id)
          .execute();
      }
    }
    await sql`SET CONSTRAINTS ludy_sign.template_document_template_index_uq IMMEDIATE`.execute(ctx.trx);

    await ctx.trx
      .updateTable('ludy_sign.template_field')
      .set({ doc_index: sql`doc_index - 1`, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('template_id', '=', row.id)
      .where('doc_index', '>', target.doc_index)
      .execute();

    const nextVersion = row.version + 1;
    await ctx.trx
      .updateTable('ludy_sign.template')
      .set({ version: nextVersion, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    ctx.audit({ templateId: row.id, removedDocumentId: target.id, remainingCount: remaining.length });
    return {
      templateId: row.id,
      removedDocumentId: target.id,
      version: nextVersion,
    };
  },
});

const templateDocumentReorder = defineCommand({
  name: 'sign.template.document.reorder',
  input: zSignTemplateDocumentReorderInput.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'internal',
  access: SIGN_WRITERS,
  target: templateTarget,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'template_document', ['doc_index', 'updated_at']),
    tableWrite(signManifest.tables, 'ludy_sign', 'template_field', ['doc_index', 'updated_at']),
    tableWrite(signManifest.tables, 'ludy_sign', 'template', [
      'source_file_id',
      'source_storage_key',
      'source_generation',
      'source_sha256',
      'source_docx_file_id',
      'source_docx_storage_key',
      'source_docx_generation',
      'source_docx_sha256',
      'merge_variables_json',
      'inspect_status',
      'inspect_error',
      'page_count',
      'page_dimensions_json',
      'detected_tags_json',
      'version',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input) => {
    userIdOf(ctx);
    const row = await lockTemplate(ctx, input.templateId);
    assertTemplateEditable(row.status);

    const existingDocs = await ctx.trx
      .selectFrom('ludy_sign.template_document')
      .select(['id', 'doc_index'])
      .where('org_id', '=', ctx.orgId)
      .where('template_id', '=', row.id)
      .orderBy('doc_index', 'asc')
      .orderBy('id', 'asc')
      .forUpdate()
      .execute();

    const uniqueIds = new Set(input.documentIds);
    if (
      uniqueIds.size !== input.documentIds.length ||
      uniqueIds.size !== existingDocs.length ||
      !existingDocs.every((d) => uniqueIds.has(d.id))
    ) {
      throw new DomainError(
        'SIGN_INVALID_DOCUMENT_ORDER',
        422,
        'documentIds must list every document in the template bundle exactly once',
      );
    }

    const oldIndexByDocId = new Map(existingDocs.map((d) => [d.id, d.doc_index]));
    const indexRemap: Array<{ oldIdx: number; newIdx: number }> = [];

    await sql`SET CONSTRAINTS ludy_sign.template_document_template_index_uq DEFERRED`.execute(ctx.trx);
    for (let idx = 0; idx < input.documentIds.length; idx++) {
      const docId = input.documentIds[idx]!;
      const newIdx = idx + 1;
      const oldIdx = oldIndexByDocId.get(docId)!;
      if (oldIdx !== newIdx) {
        indexRemap.push({ oldIdx, newIdx });
      }
      await ctx.trx
        .updateTable('ludy_sign.template_document')
        .set({ doc_index: newIdx, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', docId)
        .execute();
    }
    await sql`SET CONSTRAINTS ludy_sign.template_document_template_index_uq IMMEDIATE`.execute(ctx.trx);

    if (indexRemap.length > 0) {
      const caseBranches = sql.join(
        indexRemap.map((m) => sql`WHEN ${m.oldIdx}::smallint THEN ${m.newIdx}::smallint`),
        sql` `,
      );
      await sql`
        UPDATE ludy_sign.template_field
        SET doc_index = CASE doc_index ${caseBranches} ELSE doc_index END,
            updated_at = ${ctx.now}
        WHERE org_id = ${ctx.orgId}::uuid
          AND template_id = ${row.id}::uuid
      `.execute(ctx.trx);
    }

    const nextVersion = row.version + 1;
    await ctx.trx
      .updateTable('ludy_sign.template')
      .set({ version: nextVersion, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    ctx.audit({ templateId: row.id, documentCount: input.documentIds.length, version: nextVersion });
    return {
      templateId: row.id,
      documentIds: input.documentIds,
      version: nextVersion,
    };
  },
});

const templateArchive = defineCommand({
  name: 'sign.template.archive',
  input: zSignTemplateArchiveInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: SIGN_WRITERS,
  target: templateTarget,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'template', ['status', 'archived_at', 'archived_by', 'version', 'updated_at']),
    TEMPLATE_DIRECT_LINK_WRITE,
    SIGNING_OTP_INVALIDATE_WRITE,
  ],
  handler: async (ctx, input) => {
    const userId = userIdOf(ctx);
    const row = await lockTemplate(ctx, input.templateId);
    if (row.status === 'archived') {
      return { templateId: row.id, status: 'archived' as const, version: row.version, revokedLinks: 0 };
    }

    const { rows: revoked } = await sql<{ count: number }>`
      SELECT ludy_sign.template_direct_link_revoke_for_template(${row.id}::uuid) AS count
    `.execute(ctx.trx);
    const revokedLinks = Number(revoked[0]?.count ?? 0);

    const nextVersion = row.version + 1;
    await ctx.trx
      .updateTable('ludy_sign.template')
      .set({
        status: 'archived',
        archived_at: ctx.now,
        archived_by: userId,
        version: nextVersion,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    ctx.audit({ templateId: row.id, status: 'archived', revokedLinks, version: nextVersion });
    return { templateId: row.id, status: 'archived' as const, version: nextVersion, revokedLinks };
  },
});

const templateDirectLinkSet = defineCommand({
  name: 'sign.template.direct_link_set',
  input: zSignTemplateDirectLinkSetInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: SIGN_WRITERS,
  // Returns raw direct signing link capability token once on enable; never store plaintext in idempotency replay records.
  noIdempotency: true,
  target: templateTarget,
  writes: [TEMPLATE_DIRECT_LINK_WRITE, SIGNING_OTP_INVALIDATE_WRITE],
  handler: async (ctx, input) => {
    userIdOf(ctx);
    if (!input.enabled) {
      await lockTemplate(ctx, input.templateId);
      const { rows } = await sql<{ res: DirectLinkMutationSqlResult }>`
        SELECT ludy_sign.template_direct_link_set_v3(
          ${input.templateId}::uuid,
          false,
          ${input.requireEmailOtp ?? false},
          NULL::text,
          NULL::integer,
          NULL::timestamptz,
          false,
          false
        ) AS res
      `.execute(ctx.trx);
      const res = rows[0]?.res;
      ctx.audit({ templateId: input.templateId, enabled: false, listedOnPublicHub: false, revokedCount: res?.revokedCount ?? 0 });
      return {
        templateId: input.templateId,
        enabled: false,
        requireEmailOtp: false,
        listedOnPublicHub: false,
        maxUses: null,
        usesCount: 0,
        expiresAt: null,
        intakeSchema: null,
        url: null,
        token: null,
        lastRotatedAt: null,
      };
    }

    const parsedExpiresAt =
      input.expiresAt !== undefined ? (input.expiresAt ? new Date(input.expiresAt) : null) : undefined;
    if (parsedExpiresAt && parsedExpiresAt.getTime() <= ctx.now.getTime()) {
      throw new DomainError('SIGN_INVALID_EXPIRY', 422, 'expiresAt must be in the future');
    }

    await assertDirectLinkEligible(ctx, input.templateId);

    const { rows: existingRows } = await sql<{ state: unknown }>`
      SELECT ludy_sign.template_direct_link_state(${input.templateId}::uuid) AS state
    `.execute(ctx.trx);
    const existingState = parseDirectLinkJson(existingRows[0]?.state ?? null);

    const setIntakeGuc = input.intakeSchema !== undefined ? '1' : '0';
    const intakeJsonGuc =
      input.intakeSchema !== undefined && input.intakeSchema !== null ? JSON.stringify(input.intakeSchema) : '';
    await sql`
      SELECT pg_catalog.set_config('ludy_sign.direct_intake_schema_set', ${setIntakeGuc}, true),
             pg_catalog.set_config('ludy_sign.direct_intake_schema_json', ${intakeJsonGuc}, true)
    `.execute(ctx.trx);

    if (existingState?.enabled) {
      const nextOtp = input.requireEmailOtp ?? existingState.requireEmailOtp;
      const nextHub = input.listedOnPublicHub ?? Boolean(existingState.listedOnPublicHub);
      const updateLimits = input.maxUses !== undefined || input.expiresAt !== undefined;
      const nextMaxUses = input.maxUses !== undefined ? input.maxUses : (existingState.maxUses ?? null);
      const nextExpiresAt =
        parsedExpiresAt !== undefined
          ? parsedExpiresAt
          : existingState.expiresAt
            ? new Date(existingState.expiresAt)
            : null;
      if (nextMaxUses !== null && nextMaxUses < (existingState.usesCount ?? 0)) {
        throw new DomainError(
          'SIGN_DIRECT_LINK_MAX_USES_EXCEEDED',
          422,
          'maxUses cannot be lower than current usesCount',
        );
      }
      const { rows } = await sql<{ res: DirectLinkMutationSqlResult }>`
        SELECT ludy_sign.template_direct_link_set_v3(
          ${input.templateId}::uuid,
          true,
          ${nextOtp},
          NULL::text,
          ${nextMaxUses}::integer,
          ${nextExpiresAt}::timestamptz,
          ${updateLimits}::boolean,
          ${nextHub}::boolean
        ) AS res
      `.execute(ctx.trx);
      const res = rows[0]?.res;
      const nextIntakeSchema = parseDirectIntakeSchema(res?.intakeSchema ?? (input.intakeSchema !== undefined ? input.intakeSchema : existingState.intakeSchema));
      ctx.audit({
        templateId: input.templateId,
        enabled: true,
        requireEmailOtp: nextOtp,
        listedOnPublicHub: nextHub,
        intakeFieldCount: nextIntakeSchema?.length ?? 0,
        minted: false,
      });
      return {
        templateId: input.templateId,
        enabled: true,
        requireEmailOtp: nextOtp,
        listedOnPublicHub: res?.listedOnPublicHub ?? nextHub,
        maxUses: res?.maxUses ?? nextMaxUses,
        usesCount: res?.usesCount ?? existingState.usesCount ?? 0,
        expiresAt: res?.expiresAt ?? (nextExpiresAt ? nextExpiresAt.toISOString() : null),
        intakeSchema: nextIntakeSchema,
        url: null,
        token: null,
        lastRotatedAt: res?.lastRotatedAt ?? existingState.lastRotatedAt,
      };
    }

    const rawToken = generateRawSigningToken();
    const tokenHash = hashSigningToken(rawToken);
    const nextOtp = input.requireEmailOtp ?? false;
    const nextHub = input.listedOnPublicHub ?? false;
    const nextMaxUses = input.maxUses ?? null;
    const nextExpiresAt = parsedExpiresAt ?? null;
    const { rows } = await sql<{ res: DirectLinkMutationSqlResult }>`
      SELECT ludy_sign.template_direct_link_set_v3(
        ${input.templateId}::uuid,
        true,
        ${nextOtp},
        ${tokenHash},
        ${nextMaxUses}::integer,
        ${nextExpiresAt}::timestamptz,
        true,
        ${nextHub}::boolean
      ) AS res
    `.execute(ctx.trx);
    const res = rows[0]?.res;
    const nextIntakeSchema = parseDirectIntakeSchema(res?.intakeSchema ?? input.intakeSchema ?? null);
    ctx.audit({
      templateId: input.templateId,
      enabled: true,
      requireEmailOtp: nextOtp,
      listedOnPublicHub: nextHub,
      intakeFieldCount: nextIntakeSchema?.length ?? 0,
      minted: true,
    });
    return {
      templateId: input.templateId,
      enabled: true,
      requireEmailOtp: nextOtp,
      listedOnPublicHub: res?.listedOnPublicHub ?? nextHub,
      maxUses: res?.maxUses ?? nextMaxUses,
      usesCount: res?.usesCount ?? 0,
      expiresAt: res?.expiresAt ?? (nextExpiresAt ? nextExpiresAt.toISOString() : null),
      intakeSchema: nextIntakeSchema,
      url: `${SIGN_DIRECT_PAGE_PATH}#${rawToken}`,
      token: rawToken,
      lastRotatedAt: res?.lastRotatedAt ?? null,
    };
  },
});

const templateDirectLinkRotate = defineCommand({
  name: 'sign.template.direct_link_rotate',
  input: zSignTemplateDirectLinkRotateInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: SIGN_WRITERS,
  // Returns rotated raw direct signing link capability token once; never persist plaintext tokens.
  noIdempotency: true,
  target: templateTarget,
  writes: [TEMPLATE_DIRECT_LINK_WRITE, SIGNING_OTP_INVALIDATE_WRITE],
  handler: async (ctx, input) => {
    userIdOf(ctx);
    const parsedExpiresAt =
      input.expiresAt !== undefined ? (input.expiresAt ? new Date(input.expiresAt) : null) : undefined;
    if (parsedExpiresAt && parsedExpiresAt.getTime() <= ctx.now.getTime()) {
      throw new DomainError('SIGN_INVALID_EXPIRY', 422, 'expiresAt must be in the future');
    }
    await assertDirectLinkEligible(ctx, input.templateId);

    const { rows: existingRows } = await sql<{ state: unknown }>`
      SELECT ludy_sign.template_direct_link_state(${input.templateId}::uuid) AS state
    `.execute(ctx.trx);
    const existingState = parseDirectLinkJson(existingRows[0]?.state ?? null);
    const updateLimits = input.maxUses !== undefined || input.expiresAt !== undefined;
    const nextMaxUses = input.maxUses !== undefined ? input.maxUses : (existingState?.maxUses ?? null);
    const nextExpiresAt =
      parsedExpiresAt !== undefined
        ? parsedExpiresAt
        : existingState?.expiresAt
          ? new Date(existingState.expiresAt)
          : null;

    const setIntakeGuc = input.intakeSchema !== undefined ? '1' : '0';
    const intakeJsonGuc =
      input.intakeSchema !== undefined && input.intakeSchema !== null ? JSON.stringify(input.intakeSchema) : '';
    await sql`
      SELECT pg_catalog.set_config('ludy_sign.direct_intake_schema_set', ${setIntakeGuc}, true),
             pg_catalog.set_config('ludy_sign.direct_intake_schema_json', ${intakeJsonGuc}, true)
    `.execute(ctx.trx);

    const rawToken = generateRawSigningToken();
    const tokenHash = hashSigningToken(rawToken);
    const { rows } = await sql<{ res: DirectLinkMutationSqlResult }>`
      SELECT ludy_sign.template_direct_link_rotate_v3(
        ${input.templateId}::uuid,
        ${tokenHash},
        ${input.requireEmailOtp ?? null}::boolean,
        ${nextMaxUses}::integer,
        ${nextExpiresAt}::timestamptz,
        ${updateLimits}::boolean,
        ${input.listedOnPublicHub ?? null}::boolean
      ) AS res
    `.execute(ctx.trx);
    const res = rows[0]?.res;
    const nextIntakeSchema = parseDirectIntakeSchema(
      res?.intakeSchema ?? (input.intakeSchema !== undefined ? input.intakeSchema : existingState?.intakeSchema),
    );
    ctx.audit({
      templateId: input.templateId,
      rotated: true,
      listedOnPublicHub: Boolean(res?.listedOnPublicHub),
      intakeFieldCount: nextIntakeSchema?.length ?? 0,
      revokedCount: res?.revokedCount ?? 0,
    });
    return {
      templateId: input.templateId,
      enabled: true,
      requireEmailOtp: Boolean(res?.requireEmailOtp),
      listedOnPublicHub: Boolean(res?.listedOnPublicHub),
      maxUses: res?.maxUses ?? nextMaxUses,
      usesCount: res?.usesCount ?? 0,
      expiresAt: res?.expiresAt ?? (nextExpiresAt ? nextExpiresAt.toISOString() : null),
      intakeSchema: nextIntakeSchema,
      url: `${SIGN_DIRECT_PAGE_PATH}#${rawToken}`,
      token: rawToken,
      lastRotatedAt: res?.lastRotatedAt ?? ctx.now.toISOString(),
    };
  },
});

export const templateInstantiate = defineCommand({
  name: 'sign.template.instantiate',
  input: zSignTemplateInstantiateInput,
  risk: 'R2',
  sideEffect: 'external',
  access: SIGN_WRITERS,
  // autoSend may return minted one-time signing tokens; disable idempotency replay persistence.
  noIdempotency: true,
  target: templateTarget,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope', [
      'org_id',
      'title',
      'subject',
      'message',
      'status',
      'routing_mode',
      'approval_mode',
      'allow_delegation',
      'source_kind',
      'source_id',
      'source_file_id',
      'source_storage_key',
      'source_generation',
      'source_sha256',
      'inspect_status',
      'page_count',
      'page_dimensions_json',
      'detected_tags_json',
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
      'page_count',
      'page_dimensions_json',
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
    SIGNING_TOKEN_WRITE,
    SIGNING_OTP_INVALIDATE_WRITE,
    SIGNING_EVENT_WRITE,
    MAIL_MESSAGE_WRITE,
    WEBHOOK_DELIVERY_ENQUEUE_WRITE,
    ENVELOPE_DEPOSIT_FREEZE_WRITE,
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope_approval_step', [
      'org_id',
      'envelope_id',
      'round',
      'step_order',
      'approver_user_id',
      'status',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input) => {
    const userId = userIdOf(ctx);
    const sourceKind = input.sourceKind ?? 'standalone';
    const sourceId = input.sourceId ?? null;
    if (sourceKind === 'standalone' && sourceId !== null) {
      throw new DomainError('SIGN_INVALID_SOURCE', 422, 'Standalone envelopes cannot specify sourceId');
    }
    if (sourceKind !== 'standalone' && sourceId === null) {
      throw new DomainError('SIGN_INVALID_SOURCE', 422, 'Linked envelopes require sourceId');
    }
    assertCanCreateEnvelopeForSource(ctx, sourceKind);
    await assertCanCreateMeetingMinutesEnvelope(ctx, sourceKind, sourceId);
    await assertCanUseProjectAcceptanceSource(ctx, sourceKind, sourceId);

    const tpl = await ctx.trx
      .selectFrom('ludy_sign.template')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.templateId)
      .forShare()
      .executeTakeFirst();
    if (!tpl) throw new DomainError('SIGN_TEMPLATE_NOT_FOUND', 404, 'Template not found');
    if (tpl.status === 'archived') {
      throw new DomainError('SIGN_TEMPLATE_ARCHIVED', 409, 'Archived templates cannot instantiate envelopes');
    }
    if (tpl.inspect_status === 'failed') {
      throw new DomainError('SIGN_INSPECT_FAILED', 409, 'Template PDF failed inspection and cannot create envelopes');
    }

    const reminderDefaults = await readOrgReminderDefaults(ctx.trx, ctx.orgId);
    const expiresAt =
      input.expiresAt !== undefined
        ? input.expiresAt
          ? new Date(input.expiresAt)
          : null
        : tpl.expires_in_hours
          ? new Date(ctx.now.getTime() + Math.min(tpl.expires_in_hours, SIGN_MAX_LINK_HOURS) * 3_600_000)
          : resolveDefaultEnvelopeExpiry(undefined, reminderDefaults.default_expiry_days, ctx.now);
    if (input.expiresAt !== undefined) {
      assertValidEnvelopeExpiry(expiresAt, ctx.now);
    }

    const roles = await loadTemplateRoles(ctx, tpl.id);
    const defaultApprovers = await ctx.trx
      .selectFrom('ludy_sign.template_approver')
      .select(['step_order', 'approver_user_id'])
      .where('org_id', '=', ctx.orgId)
      .where('template_id', '=', tpl.id)
      .orderBy('step_order', 'asc')
      .execute();

    if (input.autoSend && defaultApprovers.length > 0) {
      throw new DomainError(
        'SIGN_APPROVAL_REQUIRED',
        409,
        'Templates with pre-send internal approvers cannot auto-send; instantiate as draft and complete approval first',
      );
    }
    const roleByKey = new Map(roles.map((r) => [r.role_key, r]));
    const recipientByKey = new Map<string, (typeof input.recipients)[number]>();
    for (const rec of input.recipients) {
      if (!roleByKey.has(rec.roleKey)) {
        throw new DomainError('SIGN_UNKNOWN_ROLE_KEY', 422, `Unknown template roleKey ${rec.roleKey}`);
      }
      if (recipientByKey.has(rec.roleKey)) {
        throw new DomainError('SIGN_DUPLICATE_ROLE_KEY', 422, `Duplicate recipient for roleKey ${rec.roleKey}`);
      }
      recipientByKey.set(rec.roleKey, rec);
    }

    const fixedUserIds = Array.from(
      new Set(roles.filter((r) => r.signer_role !== 'cc' && r.fixed_user_id).map((r) => r.fixed_user_id!)),
    );
    const fixedProfilesByUserId = new Map<string, { displayName: string | null; email: string | null; role: string }>();
    if (fixedUserIds.length > 0) {
      const activeWriters = await ctx.trx
        .selectFrom('ludy_kernel.tenant_member')
        .select(['user_id', 'role'])
        .where('org_id', '=', ctx.orgId)
        .where('user_id', 'in', fixedUserIds)
        .where('role', 'in', ['owner', 'admin', 'member'])
        .execute();
      const activeRoleByUid = new Map(activeWriters.map((m) => [m.user_id, m.role]));
      const { rows: profileRows } = await sql<{ user_id: string; email: string | null; display_name: string | null }>`
        SELECT user_id, email, display_name FROM ludy_kernel.member_profiles(${fixedUserIds}::uuid[])
      `.execute(ctx.trx);
      for (const p of profileRows) {
        const mRole = activeRoleByUid.get(p.user_id);
        if (mRole) {
          fixedProfilesByUserId.set(p.user_id, {
            displayName: p.display_name ? p.display_name.trim() : null,
            email: p.email ? p.email.trim().toLowerCase() : null,
            role: mRole,
          });
        }
      }
      for (const uid of fixedUserIds) {
        if (!fixedProfilesByUserId.has(uid)) {
          throw new DomainError(
            'SIGN_INVALID_SIGNER',
            422,
            `Assigned member ${uid} is no longer an active writer in this organization`,
          );
        }
      }
    }

    interface ResolvedTemplateRole {
      templateRoleId: string;
      roleKey: string;
      routingOrder: number;
      signerRole: (typeof roles)[number]['signer_role'];
      roleLabel: string;
      name: string;
      email: string | null;
      phone: string | null;
      deliveryMode: (typeof roles)[number]['delivery_mode'];
      requireEmailOtp: boolean;
      userId: string | null;
    }

    const resolvedRoles: ResolvedTemplateRole[] = roles.flatMap((role): ResolvedTemplateRole[] => {
      const fixedProfile = role.signer_role !== 'cc' && role.fixed_user_id
        ? fixedProfilesByUserId.get(role.fixed_user_id)
        : undefined;
      const rec = recipientByKey.get(role.role_key);
      if (!rec && !fixedProfile) {
        if (role.signer_role !== 'cc') {
          throw new DomainError('SIGN_RECIPIENT_REQUIRED', 422, `Recipient is required for role ${role.role_label} (${role.role_key})`);
        }
        return [];
      }
      const deliveryMode = rec?.deliveryMode ?? role.delivery_mode;
      const requireEmailOtp = rec?.requireEmailOtp ?? role.require_email_otp;
      if (role.signer_role === 'cc' && requireEmailOtp) {
        throw new DomainError('SIGN_INVALID_SIGNER', 422, 'CC recipients cannot require email OTP');
      }
      if (fixedProfile) {
        if (
          (sourceKind === 'hr_contract' || sourceKind === 'meeting_minutes') &&
          deliveryMode !== 'email' &&
          role.fixed_user_id !== userId &&
          fixedProfile.role === 'member'
        ) {
          throw new DomainError(
            'SIGN_INVALID_SIGNER',
            422,
            'Link-delivery countersigning on confidential envelopes requires an owner, admin, or the envelope creator',
          );
        }
        const suppliedEmail = rec?.email ? rec.email.trim().toLowerCase() : null;
        if (suppliedEmail && fixedProfile.email && suppliedEmail !== fixedProfile.email) {
          throw new DomainError(
            'SIGN_INVALID_SIGNER',
            422,
            `Recipient email does not match assigned member for role ${role.role_label}`,
          );
        }
        const boundEmail = fixedProfile.email ?? null;
        if ((deliveryMode === 'email' || requireEmailOtp) && !boundEmail) {
          throw new DomainError('SIGN_EMAIL_REQUIRED', 422, `Email address is required for role ${role.role_label}`);
        }
        const boundName =
          fixedProfile.displayName ||
          role.role_label.trim() ||
          (boundEmail ? boundEmail.split('@')[0] : null) ||
          'Signer';
        return [
          {
            templateRoleId: role.id,
            roleKey: role.role_key,
            routingOrder: role.routing_order,
            signerRole: role.signer_role,
            roleLabel: role.role_label,
            name: boundName.slice(0, 200),
            email: boundEmail,
            phone: null,
            deliveryMode,
            requireEmailOtp,
            userId: role.fixed_user_id!,
          },
        ];
      }
      const email = rec!.email ? rec!.email.trim().toLowerCase() : null;
      if ((deliveryMode === 'email' || requireEmailOtp) && !email) {
        throw new DomainError('SIGN_EMAIL_REQUIRED', 422, `Email address is required for role ${role.role_label}`);
      }
      return [
        {
          templateRoleId: role.id,
          roleKey: role.role_key,
          routingOrder: role.routing_order,
          signerRole: role.signer_role,
          roleLabel: role.role_label,
          name: rec!.name,
          email,
          phone: rec!.phone ?? null,
          deliveryMode,
          requireEmailOtp,
          userId: null,
        },
      ];
    });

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

    interface InstantiateDocSpec {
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
              sourceDocxFileId: tpl.source_docx_file_id,
              sourceDocxStorageKey: tpl.source_docx_storage_key,
              sourceDocxGeneration: tpl.source_docx_generation,
              sourceDocxSha256: tpl.source_docx_sha256,
              mergeVariables: parseMergeVariables(tpl.merge_variables_json),
              detectedTags: parseDetectedTags(tpl.detected_tags_json, null),
              inspectStatus: tpl.inspect_status,
              pageCount: tpl.page_count,
              sizeBytes: Number(baseFileSizeRow?.size_bytes ?? 0),
            },
          ];

    if (rawDocs.some((d) => d.inspectStatus === 'failed')) {
      throw new DomainError('SIGN_INSPECT_FAILED', 409, 'Template PDF failed inspection and cannot create envelopes');
    }

    const unionMergeVars: string[] = [];
    const unionVarSet = new Set<string>();
    for (const d of rawDocs) {
      for (const v of d.mergeVariables) {
        if (!unionVarSet.has(v)) {
          unionVarSet.add(v);
          unionMergeVars.push(v);
        }
      }
    }
    const tplMergeVariables = unionMergeVars.length > 0 ? unionMergeVars : parseMergeVariables(tpl.merge_variables_json);
    const tplMergeVarSet = new Set(tplMergeVariables);
    const mergeEntries = input.mergeValues ? Object.entries(input.mergeValues) : [];
    const hasQuoteItems = input.quoteItems !== undefined;
    const anySourceDocx = rawDocs.some((d) => d.sourceDocxFileId !== null);
    if ((mergeEntries.length > 0 || hasQuoteItems) && !anySourceDocx) {
      throw new DomainError(
        'SIGN_MERGE_NO_SOURCE_DOCX',
        422,
        'Template does not retain a source Word (.docx) document for merge rendering',
      );
    }
    if (mergeEntries.length > 0) {
      for (const [varKey] of mergeEntries) {
        if (!tplMergeVarSet.has(varKey)) {
          throw new DomainError(
            'SIGN_INVALID_MERGE_VARIABLE',
            422,
            `Unknown merge variable key: ${varKey}`,
          );
        }
      }
    }

    const computedQuote = hasQuoteItems
      ? computeSignQuoteTable({
          rows: input.quoteItems!,
          currency: input.quoteCurrency ?? 'VND',
        })
      : null;

    const computedQuoteSummaryVars: Record<string, string> = {};
    if (computedQuote) {
      for (const [k, v] of Object.entries(computedQuote.summaryVariables)) {
        if (tplMergeVarSet.has(k)) {
          computedQuoteSummaryVars[k] = v;
        }
      }
    }

    const pendingMergePayload: Record<string, unknown> = computedQuote
      ? {
          ...input.mergeValues,
          ...computedQuoteSummaryVars,
          __tables: { items: computedQuote.rows },
        }
      : { ...input.mergeValues };

    let starterReflowDoc: {
      fileId: string;
      storageKey: string;
      generation: string;
      sha256: string;
      sizeBytes: number;
      pageCount: number;
      pageDimensionsJson: string;
      preplacedByRoleAndType: Map<string, (typeof input.starterReflow extends undefined ? never : NonNullable<typeof input.starterReflow>['preplacedFields'][number])>;
    } | null = null;

    if (input.starterReflow) {
      if (sourceKind === 'hr_contract' || sourceKind === 'meeting_minutes') {
        throw new DomainError(
          'SIGN_FORBIDDEN',
          403,
          'Starter dynamic reflow cannot be applied to confidential HR contract or meeting minutes envelopes',
        );
      }
      if (!parseStarterConfig(tpl.starter_config_json)) {
        throw new DomainError(
          'SIGN_INVALID_STARTER_REFLOW',
          422,
          'Template does not define a Dynamic Reflow Starter configuration',
        );
      }
      const reflowFile = await requireSignSourceFile(ctx, input.starterReflow.fileId);
      await assertNonConfidentialTemplateFile(
        ctx,
        reflowFile.id,
        'Confidential HR contract or meeting minutes documents cannot be used in starter reflow',
      );
      const preplacedByRoleAndType = new Map<string, NonNullable<typeof input.starterReflow>['preplacedFields'][number]>();
      for (const pf of input.starterReflow.preplacedFields) {
        if (pf.pageNumber > input.starterReflow.pageCount) {
          throw new DomainError('SIGN_FIELD_OUT_OF_BOUNDS', 422, 'Preplaced starter field exceeds rendered page count');
        }
        preplacedByRoleAndType.set(`${pf.roleKey}:${pf.fieldType}`, pf);
      }
      starterReflowDoc = {
        fileId: reflowFile.id,
        storageKey: reflowFile.storage_key,
        generation: reflowFile.generation,
        sha256: reflowFile.sha256,
        sizeBytes: reflowFile.sizeBytes,
        pageCount: input.starterReflow.pageCount,
        pageDimensionsJson: JSON.stringify(buildA4PageDimensions(input.starterReflow.pageCount)),
        preplacedByRoleAndType,
      };
    }

    const docSpecs: InstantiateDocSpec[] = rawDocs.map((d) => {
      if (starterReflowDoc && d.docIndex === 1) {
        return {
          ...d,
          fileId: starterReflowDoc.fileId,
          storageKey: starterReflowDoc.storageKey,
          generation: starterReflowDoc.generation,
          sourceSha256: starterReflowDoc.sha256,
          inspectStatus: 'passed',
          pageCount: starterReflowDoc.pageCount,
          sizeBytes: starterReflowDoc.sizeBytes,
          needsDocxMerge: false,
        };
      }
      return {
        ...d,
        needsDocxMerge: Boolean(
          d.sourceDocxFileId &&
            d.sourceDocxStorageKey &&
            d.sourceDocxGeneration &&
            d.sourceDocxSha256 &&
            (d.mergeVariables.length > 0 || (rawDocs.length === 1 && (mergeEntries.length > 0 || hasQuoteItems))),
        ),
      };
    });
    const anyNeedsDocxMerge = docSpecs.some((d) => d.needsDocxMerge);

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

    if (input.autoSend) {
      if (anyNeedsDocxMerge) {
        throw new DomainError(
          'SIGN_MERGE_REVIEW_REQUIRED',
          409,
          'Merged Word document must be rendered and reviewed before sending',
        );
      }
      if (docSpecs.some((d) => d.inspectStatus !== 'passed' || d.pageCount === null)) {
        throw new DomainError('SIGN_DOCUMENT_NOT_INSPECTED', 409, 'Document must pass PDF inspection before sending');
      }
      const totalPages = docSpecs.reduce((acc, d) => acc + (d.pageCount ?? 0), 0);
      if (totalPages > SIGN_MAX_PAGES) {
        throw new DomainError(
          'SIGN_PAGE_LIMIT_EXCEEDED',
          422,
          `Total PDF pages (${totalPages}) exceed ${SIGN_MAX_PAGES} page limit`,
        );
      }
      const totalBytes = docSpecs.reduce((acc, d) => acc + d.sizeBytes, 0);
      if (totalBytes > EXTRACT_LIMITS.maxFileBytes) {
        throw new DomainError(
          'SIGN_PACKET_SIZE_LIMIT',
          422,
          'Total PDF size across packet documents exceeds 25 MiB limit',
        );
      }
      if (resolvedRoles.filter((r) => r.signerRole !== 'cc').length === 0) {
        throw new DomainError('SIGN_NO_SIGNERS', 409, 'Template requires at least one signer or approver role before sending');
      }
    }

    const inheritedSummary = parseSharedSummary(tpl.shared_summary_json, tpl.page_count);
    const inheritedShareFlag = Boolean(tpl.share_summary_with_signers && inheritedSummary !== null);
    const firstDocSpec = docSpecs[0]!;

    const env = await insertEnvelopeGuardingProjectAcceptance(sourceKind, () =>
      ctx.trx
        .insertInto('ludy_sign.envelope')
        .values({
          org_id: ctx.orgId,
          title: input.title ?? tpl.title,
          subject: input.subject === undefined ? tpl.subject : input.subject,
          message: input.message === undefined ? tpl.message : input.message,
          status: 'draft',
          routing_mode: tpl.routing_mode,
          approval_mode: tpl.approval_mode,
          allow_delegation: input.allowDelegation ?? tpl.allow_delegation,
          source_kind: sourceKind,
          source_id: sourceId,
          source_file_id: firstDocSpec.fileId,
          source_storage_key: firstDocSpec.storageKey,
          source_generation: firstDocSpec.generation,
          source_sha256: firstDocSpec.sourceSha256,
          inspect_status: starterReflowDoc ? 'passed' : 'pending',
          page_count: starterReflowDoc ? starterReflowDoc.pageCount : null,
          page_dimensions_json: starterReflowDoc ? starterReflowDoc.pageDimensionsJson : null,
          share_summary_with_signers: inheritedShareFlag,
          shared_summary_json: inheritedSummary ? JSON.stringify(inheritedSummary) : null,
          pending_merge_values_json: anyNeedsDocxMerge ? JSON.stringify(pendingMergePayload) : null,
          auto_remind_before_expiry: reminderDefaults.auto_remind_before_expiry_default,
          ...envelopeCadenceColumnsOf(reminderDefaults),
          expires_at: expiresAt,
          created_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returningAll()
        .executeTakeFirstOrThrow(),
    );

    const insertedEnvDocs = await ctx.trx
      .insertInto('ludy_sign.envelope_document')
      .values(
        docSpecs.map((d) => ({
          org_id: ctx.orgId,
          envelope_id: env.id,
          doc_index: d.docIndex,
          title: docSpecs.length === 1 && input.title ? input.title : d.title,
          file_id: d.fileId,
          storage_key: d.storageKey,
          generation: d.generation,
          source_sha256: d.sourceSha256,
          inspect_status: starterReflowDoc && d.docIndex === 1 ? ('passed' as const) : ('pending' as const),
          page_count: starterReflowDoc && d.docIndex === 1 ? starterReflowDoc.pageCount : null,
          page_dimensions_json: starterReflowDoc && d.docIndex === 1 ? starterReflowDoc.pageDimensionsJson : null,
          created_at: ctx.now,
          updated_at: ctx.now,
        })),
      )
      .returning(['id', 'doc_index'])
      .execute();

    const envDocByIndex = new Map(insertedEnvDocs.map((ed) => [ed.doc_index, ed.id]));
    const pendingDocxMergeDocs = docSpecs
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
    const pendingDocxMergeDocIds = pendingDocxMergeDocs.map((d) => d.documentId);

    const preMergeDetectedTagsByDoc = Object.fromEntries(
      docSpecs.map((d) => [String(d.docIndex), d.detectedTags]),
    );

    await appendSigningEvent(ctx.trx, {
      orgId: ctx.orgId,
      envelopeId: env.id,
      eventType: 'envelope_created',
      actorType: 'user',
      actorId: userId,
      actorLabel: actorLabelOfCtx(ctx),
      documentSha256: env.source_sha256,
      payloadJson: {
        routingMode: env.routing_mode,
        sourceKind,
        ...(sourceId ? { sourceId } : {}),
        templateId: tpl.id,
        documentCount: docSpecs.length,
        preMergeDetectedTagsByDoc,
        ...(docSpecs.length === 1 ? { preMergeDetectedTags: docSpecs[0]!.detectedTags } : {}),
        ...(anyNeedsDocxMerge
          ? { pendingDocxMerge: true, pendingDocxMergeDocIds, pendingDocxMergeDocs }
          : {}),
      },
      occurredAt: ctx.now,
    });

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

    if (resolvedRoles.length > 0) {
      let insertedSigners: Array<{
        id: string;
        routing_order: number;
        signer_role: string;
        role_label: string;
        email: string | null;
        delivery_mode: string;
        user_id: string | null;
        created_at: Date;
      }>;
      try {
        insertedSigners = await ctx.trx
          .insertInto('ludy_sign.signer')
          .values(
            resolvedRoles.map((r) => ({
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

      resolvedRoles.forEach((r, idx) => {
        const s = insertedSigners[idx];
        if (s) signerByTemplateRoleId.set(r.templateRoleId, s);
      });
    }

    if (defaultApprovers.length > 0) {
      const approverIds = defaultApprovers.map((a) => a.approver_user_id);
      const { rows: activeMembers } = await sql<{ user_id: string; role: string }>`
        SELECT user_id, role
        FROM ludy_sign.active_member_roles_for_users(${ctx.orgId}::uuid, ${approverIds}::uuid[])
      `.execute(ctx.trx);
      const memberRoleMap = new Map(activeMembers.map((m) => [m.user_id, m.role]));
      const eligibleApprovers: Array<{ step_order: number; approver_user_id: string }> = [];
      for (const a of defaultApprovers) {
        const mRole = memberRoleMap.get(a.approver_user_id);
        if (!mRole) {
          throw new DomainError(
            'SIGN_APPROVAL_INVALID_APPROVER',
            422,
            'Default template approver is no longer an active non-viewer organization member',
          );
        }
        if (sourceKind === 'hr_contract' && mRole !== 'owner' && mRole !== 'admin' && a.approver_user_id !== userId) {
          throw new DomainError(
            'SIGN_APPROVAL_INVALID_APPROVER',
            422,
            'HR contract default approver must be an organization owner or admin',
          );
        }
        if (sourceKind === 'meeting_minutes') {
          const { rows: mmRows } = await sql<{ allowed: boolean }>`
            SELECT ludy_sign.is_meeting_minutes_reader_for_user(
              ${ctx.orgId}::uuid,
              ${sourceId}::uuid,
              ${a.approver_user_id}::uuid
            ) AS allowed
          `.execute(ctx.trx);
          if (!mmRows[0]?.allowed) {
            throw new DomainError(
              'SIGN_APPROVAL_INVALID_APPROVER',
              422,
              'Meeting-minutes default approver does not have access to the source meeting',
            );
          }
        }
        eligibleApprovers.push(a);
      }
      if (eligibleApprovers.length > 0) {
        await ctx.trx
          .insertInto('ludy_sign.envelope_approval_step')
          .values(
            eligibleApprovers.map((a) => ({
              org_id: ctx.orgId,
              envelope_id: env.id,
              round: 0,
              step_order: a.step_order,
              approver_user_id: a.approver_user_id,
              status: 'configured' as const,
              created_at: ctx.now,
              updated_at: ctx.now,
            })),
          )
          .execute();
      }
    }

    const roleKeyByTemplateRoleId = new Map(roles.map((r) => [r.id, r.role_key]));
    const doc1EnvDocId = envDocByIndex.get(1) ?? null;
    const fieldInsertValues = fields.flatMap((f) => {
      const signer = signerByTemplateRoleId.get(f.template_role_id);
      if (!signer) return [];
      const instOptions = parseFieldOptions(f.options_json);
      const instCondition = parseFieldCondition(f.condition_json);
      const instFormula = parseFieldFormula(f.formula_json);
      const instValidation = parseFieldValidation(f.validation_json);
      const targetEnvDocId = envDocByIndex.get(f.doc_index ?? 1) ?? doc1EnvDocId;
      const roleKey = roleKeyByTemplateRoleId.get(f.template_role_id);
      const reflowMatch =
        starterReflowDoc && (f.doc_index ?? 1) === 1 && roleKey
          ? starterReflowDoc.preplacedByRoleAndType.get(`${roleKey}:${f.field_type}`)
          : undefined;
      return [
        {
          org_id: ctx.orgId,
          envelope_id: env.id,
          document_id: targetEnvDocId,
          signer_id: signer.id,
          field_key: f.field_key ?? null,
          field_type: f.field_type,
          page_number: reflowMatch ? reflowMatch.pageNumber : f.page_number,
          x_norm: formatSignMicroNorm(toSignMicroNorm(reflowMatch ? reflowMatch.xNorm : Number(f.x_norm))),
          y_norm: formatSignMicroNorm(toSignMicroNorm(reflowMatch ? reflowMatch.yNorm : Number(f.y_norm))),
          w_norm: formatSignMicroNorm(toSignMicroNorm(reflowMatch ? reflowMatch.wNorm : Number(f.w_norm))),
          h_norm: formatSignMicroNorm(toSignMicroNorm(reflowMatch ? reflowMatch.hNorm : Number(f.h_norm))),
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
            .returning(['id', 'signer_id', 'field_key', 'field_type', 'page_number', 'condition_json', 'formula_json'])
            .execute()
        : [];

    const inheritedDocIndices = new Set<number>();
    if (starterReflowDoc) {
      inheritedDocIndices.add(1);
    }
    for (const d of docSpecs) {
      if (starterReflowDoc && d.docIndex === 1) {
        continue;
      }
      if (d.needsDocxMerge || d.inspectStatus !== 'passed' || d.pageCount === null) {
        continue;
      }
      const envDocId = envDocByIndex.get(d.docIndex);
      if (d.tdId && envDocId) {
        const { rows: inheritRows } = await sql<{ inherited: boolean }>`
          SELECT ludy_sign.template_inherit_inspect_document(${d.tdId}::uuid, ${envDocId}::uuid) AS inherited
        `.execute(ctx.trx);
        if (inheritRows[0]?.inherited) {
          inheritedDocIndices.add(d.docIndex);
        }
      } else if (docSpecs.length === 1) {
        const { rows: inheritRows } = await sql<{ inherited: boolean }>`
          SELECT ludy_sign.template_inherit_inspect(${tpl.id}::uuid, ${env.id}::uuid) AS inherited
        `.execute(ctx.trx);
        if (inheritRows[0]?.inherited) {
          inheritedDocIndices.add(d.docIndex);
        }
      }
    }

    const syncedEnv = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select(['inspect_status', 'page_count', 'version'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', env.id)
      .executeTakeFirstOrThrow();
    const effectiveInspectStatus = syncedEnv.inspect_status;
    const effectivePageCount = syncedEnv.page_count;

    for (const d of docSpecs) {
      const envDocId = envDocByIndex.get(d.docIndex);
      if (d.needsDocxMerge) {
        await ctx.emit('sign.docx_merge.queued', {
          envelopeId: env.id,
          templateId: tpl.id,
          ...(envDocId ? { documentId: envDocId, docIndex: d.docIndex } : {}),
          sourceDocxFileId: d.sourceDocxFileId!,
          sourceDocxStorageKey: d.sourceDocxStorageKey!,
          sourceDocxGeneration: d.sourceDocxGeneration!,
          sourceDocxSha256: d.sourceDocxSha256!,
          createdBy: userId,
        });
      } else if (!inheritedDocIndices.has(d.docIndex)) {
        if (docSpecs.length === 1) {
          await ctx.emit('sign.envelope.inspect_queued', { envelopeId: env.id });
        } else if (envDocId) {
          await ctx.emit('sign.envelope.document_inspect_queued', {
            envelopeId: env.id,
            documentId: envDocId,
          });
        }
      } else if (d.pageCount !== null) {
        await ctx.emit('sign.vault.page_index_queued', {
          envelopeId: env.id,
          ...(envDocId ? { documentId: envDocId } : {}),
          docIndex: d.docIndex,
        });
      }
    }

    let links: IssuedSigningLink[] = [];
    let finalStatus: 'draft' | 'sent' = 'draft';
    let finalVersion = syncedEnv.version;

    if (input.autoSend) {
      const sent = await sendDraftEnvelope(ctx, {
        envelope: {
          id: env.id,
          title: env.title,
          subject: env.subject,
          source_kind: sourceKind,
          created_by: userId,
          routing_mode: env.routing_mode,
          inspect_status: effectiveInspectStatus,
          page_count: effectivePageCount,
          expires_at: env.expires_at,
          source_sha256: env.source_sha256,
          version: syncedEnv.version,
        },
        signers: Array.from(signerByTemplateRoleId.values()),
        fields: insertedFields,
        userId,
      });
      links = sent.links;
      finalStatus = sent.status;
      finalVersion = sent.version;
    }

    ctx.audit({
      templateId: tpl.id,
      envelopeId: env.id,
      autoSend: input.autoSend,
      status: finalStatus,
      documentCount: docSpecs.length,
      ...(anyNeedsDocxMerge ? { hasMergeValues: true, mergeKeyCount: mergeEntries.length } : {}),
    });
    return {
      envelopeId: env.id,
      status: finalStatus,
      version: finalVersion,
      links,
    };
  },
});

const zDocxMergeComplete = z.discriminatedUnion('outcome', [
  z.strictObject({
    envelopeId: zId,
    documentId: zId.optional(),
    sourceDocxSha256: z.string().regex(SIGN_SHA256_HEX_PATTERN),
    outcome: z.literal('passed'),
    fileId: zId,
    storageKey: z.string().min(1),
    generation: z.string().min(1),
    sha256: z.string().regex(SIGN_SHA256_HEX_PATTERN),
    pageCount: z.number().int().min(1).max(SIGN_MAX_PAGES),
    pageDimensions: zSignInspectPageDimensions,
    detectedTags: zSignInspectDetectedTags.optional().default([]),
    pages: z
      .array(
        z.strictObject({
          page: z.number().int().min(1).max(SIGN_MAX_PAGES),
          text: z.string().max(EXTRACT_LIMITS.maxTextChars),
        }),
      )
      .min(1)
      .max(SIGN_MAX_PAGES)
      .optional(),
  }),
  z.strictObject({
    envelopeId: zId,
    documentId: zId.optional(),
    sourceDocxSha256: z.string().regex(SIGN_SHA256_HEX_PATTERN),
    outcome: z.literal('failed'),
    error: z.string().trim().min(1).max(500),
  }),
]);

export const docxMergeComplete = defineCommand({
  name: 'sign.docx_merge.complete',
  input: zDocxMergeComplete,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'sign.envelope', id: input.envelopeId }),
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope', [
      'status',
      'sent_at',
      'expired_at',
      'source_file_id',
      'source_storage_key',
      'source_generation',
      'source_sha256',
      'inspect_status',
      'inspect_error',
      'page_count',
      'page_dimensions_json',
      'detected_tags_json',
      'pending_merge_values_json',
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
    tableWrite(signManifest.tables, 'ludy_sign', 'field', [
      'page_number',
      'x_norm',
      'y_norm',
      'w_norm',
      'h_norm',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'signer', ['status', 'updated_at']),
    tableWrite(signManifest.tables, 'ludy_sign', 'signing_token', ['revoked_at', 'revoked_by']),
    SIGNING_OTP_INVALIDATE_WRITE,
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope_page_text', ENVELOPE_PAGE_TEXT_WRITE_COLS),
    ENVELOPE_DEPOSIT_FREEZE_WRITE,
    SIGNING_EVENT_WRITE,
    WEBHOOK_DELIVERY_ENQUEUE_WRITE,
  ],
  handler: async (ctx, input) => {
    assertSystemCommand(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select([
        'id',
        'status',
        'source_kind',
        'routing_mode',
        'direct_link_id',
        'inspect_status',
        'page_count',
        'source_sha256',
        'expires_at',
        'bulk_send_id',
        'created_by',
        'version',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .forUpdate()
      .executeTakeFirst();
    if (!row) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    }

    const envDocs = await ctx.trx
      .selectFrom('ludy_sign.envelope_document as ed')
      .leftJoin('ludy_kernel.file as f', (join) =>
        join.onRef('f.org_id', '=', 'ed.org_id').onRef('f.id', '=', 'ed.file_id'),
      )
      .select(['ed.id', 'ed.doc_index', 'ed.inspect_status', 'ed.page_count', 'f.size_bytes'])
      .where('ed.org_id', '=', ctx.orgId)
      .where('ed.envelope_id', '=', row.id)
      .orderBy('ed.doc_index', 'asc')
      .orderBy('ed.id', 'asc')
      .forUpdate('ed')
      .execute();

    const targetDoc = input.documentId
      ? envDocs.find((d) => d.id === input.documentId)
      : envDocs[0];
    if (input.documentId && !targetDoc) {
      throw new DomainError('SIGN_DOCUMENT_NOT_FOUND', 404, 'Envelope document not found');
    }

    const alreadyHandled =
      row.status !== 'draft' ||
      (targetDoc ? targetDoc.inspect_status !== 'pending' : row.inspect_status !== 'pending');
    if (alreadyHandled) {
      const currentStatus = targetDoc ? targetDoc.inspect_status : row.inspect_status;
      ctx.audit({
        envelopeId: row.id,
        ...(targetDoc ? { documentId: targetDoc.id } : {}),
        status: row.status,
        inspectStatus: currentStatus,
        alreadyHandled: true,
        idempotent: currentStatus !== 'pending',
      });
      return {
        envelopeId: row.id,
        ...(targetDoc ? { documentId: targetDoc.id } : {}),
        inspectStatus: currentStatus,
        pageCount: targetDoc ? targetDoc.page_count : row.page_count,
      };
    }

    const createdEvt = await ctx.trx
      .selectFrom('ludy_sign.signing_event')
      .select(['payload_json'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', row.id)
      .where('event_type', '=', 'envelope_created')
      .orderBy('seq', 'asc')
      .executeTakeFirst();
    const rawPendingMergeIds =
      createdEvt?.payload_json &&
      typeof createdEvt.payload_json === 'object' &&
      !Array.isArray(createdEvt.payload_json) &&
      Array.isArray((createdEvt.payload_json as { pendingDocxMergeDocIds?: unknown }).pendingDocxMergeDocIds)
        ? (createdEvt.payload_json as { pendingDocxMergeDocIds: unknown[] }).pendingDocxMergeDocIds.filter(
            (x): x is string => typeof x === 'string',
          )
        : null;
    const pendingMergeIdSet = rawPendingMergeIds ? new Set(rawPendingMergeIds) : null;
    const otherPendingMergeDocs = envDocs.filter(
      (d) =>
        d.id !== targetDoc?.id &&
        d.inspect_status === 'pending' &&
        (pendingMergeIdSet === null || pendingMergeIdSet.has(d.id)),
    );
    const clearPendingMergeValues = otherPendingMergeDocs.length === 0;

    const nextVersion = row.version + 1;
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

      const fileRow = await ctx.trx
        .selectFrom('ludy_kernel.file')
        .select(['id', 'storage_key', 'generation', 'sha256', 'source', 'size_bytes'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.fileId)
        .executeTakeFirst();
      if (
        !fileRow ||
        fileRow.source !== 'sign_document' ||
        fileRow.storage_key !== input.storageKey ||
        fileRow.generation !== input.generation ||
        fileRow.sha256 !== input.sha256
      ) {
        throw new DomainError('SIGN_INVALID_SOURCE_FILE', 422, 'Merged PDF file triple does not match verified kernel file record');
      }

      const siblingDocs = envDocs.filter((d) => d.id !== targetDoc?.id);
      const siblingPages = siblingDocs.reduce((acc, d) => acc + (d.page_count ?? 0), 0);
      const siblingBytes = siblingDocs.reduce((acc, d) => acc + Number(d.size_bytes ?? 0), 0);
      const mergedPdfBytes = Number(fileRow.size_bytes ?? 0);
      const limitErr =
        targetDoc && siblingPages + input.pageCount > SIGN_MAX_PAGES
          ? `Total PDF pages (${siblingPages + input.pageCount}) exceed ${SIGN_MAX_PAGES} page limit`
          : targetDoc && siblingBytes + mergedPdfBytes > EXTRACT_LIMITS.maxFileBytes
            ? 'Total PDF size across packet documents exceeds 25 MiB limit'
            : null;
      if (targetDoc && limitErr !== null) {
        await ctx.trx
          .updateTable('ludy_sign.envelope_document')
          .set({
            inspect_status: 'failed',
            inspect_error: limitErr,
            page_count: null,
            page_dimensions_json: null,
            detected_tags_json: null,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', targetDoc.id)
          .execute();
        await ctx.trx
          .updateTable('ludy_sign.envelope')
          .set({
            ...(clearPendingMergeValues ? { pending_merge_values_json: null } : {}),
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
          actorLabel: actorLabelOfCtx(ctx),
          documentSha256: row.source_sha256,
          payloadJson: {
            documentId: targetDoc.id,
            mergedFromDocxSha256: input.sourceDocxSha256,
            error: limitErr,
          },
          occurredAt: ctx.now,
        });
        if (row.bulk_send_id !== null) {
          await ctx.emit('sign.bulk.recipient_ready', {
            bulkSendId: row.bulk_send_id,
            envelopeId: row.id,
            outcome: 'failed',
          });
        }
        ctx.audit({
          envelopeId: row.id,
          documentId: targetDoc.id,
          inspectStatus: 'failed',
          mergedFromDocxSha256: input.sourceDocxSha256,
        });
        return { envelopeId: row.id, documentId: targetDoc.id, inspectStatus: 'failed' as const, pageCount: null };
      }

      // Re-anchor placed fields that match the template's original detected tags in (roleKey, fieldType)
      // document order, keeping manually placed or manually adjusted fields untouched, and verify every
      // field remains within the flattened PDF page bounds before writing passed status.
      const createdPayload = (createdEvt?.payload_json ?? {}) as {
        templateId?: unknown;
        preMergeDetectedTags?: unknown;
        preMergeDetectedTagsByDoc?: Record<string, unknown>;
        requiredSignerIds?: unknown;
      };
      let preMergeTemplateTags: ReturnType<typeof parseDetectedTags> = [];
      const docKey = String(targetDoc?.doc_index ?? 1);
      if (
        createdPayload.preMergeDetectedTagsByDoc &&
        typeof createdPayload.preMergeDetectedTagsByDoc === 'object' &&
        !Array.isArray(createdPayload.preMergeDetectedTagsByDoc) &&
        Array.isArray(createdPayload.preMergeDetectedTagsByDoc[docKey])
      ) {
        preMergeTemplateTags = parseDetectedTags(createdPayload.preMergeDetectedTagsByDoc[docKey], null);
      } else if (Array.isArray(createdPayload.preMergeDetectedTags)) {
        preMergeTemplateTags = parseDetectedTags(createdPayload.preMergeDetectedTags, null);
      } else if (typeof createdPayload.templateId === 'string') {
        if (targetDoc) {
          const tplDocRow = await ctx.trx
            .selectFrom('ludy_sign.template_document')
            .select(['detected_tags_json'])
            .where('org_id', '=', ctx.orgId)
            .where('template_id', '=', createdPayload.templateId)
            .where('doc_index', '=', targetDoc.doc_index)
            .executeTakeFirst();
          if (tplDocRow) {
            preMergeTemplateTags = parseDetectedTags(tplDocRow.detected_tags_json, null);
          }
        }
        if (preMergeTemplateTags.length === 0) {
          const tplRow = await ctx.trx
            .selectFrom('ludy_sign.template')
            .select(['detected_tags_json'])
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', createdPayload.templateId)
            .executeTakeFirst();
          if (tplRow) {
            preMergeTemplateTags = parseDetectedTags(tplRow.detected_tags_json, null);
          }
        }
      }

      const envSigners = await ctx.trx
        .selectFrom('ludy_sign.signer')
        .select(['id', 'role_key', 'routing_order', 'signer_role'])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', row.id)
        .orderBy('routing_order', 'asc')
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .execute();

      const resolveTagSignerId = (tag: ReturnType<typeof parseDetectedTags>[number]): string | null => {
        const byKey = envSigners.find((s) => s.role_key === tag.roleKey);
        if (byKey) return byKey.signer_role !== 'cc' ? byKey.id : null;
        const byOrder = envSigners.find(
          (s) =>
            s.signer_role !== 'cc' &&
            (!s.role_key || !/^r[1-9]\d*$/.test(s.role_key)) &&
            s.routing_order === tag.roleOrder,
        );
        return byOrder?.id ?? null;
      };

      const sortTags = (tags: ReturnType<typeof parseDetectedTags>) =>
        [...tags].sort((a, b) => a.pageNumber - b.pageNumber || a.yNorm - b.yNorm || a.xNorm - b.xNorm);
      const bucketTags = (tags: ReturnType<typeof parseDetectedTags>) => {
        const map = new Map<string, ReturnType<typeof parseDetectedTags>>();
        for (const tag of sortTags(tags)) {
          const signerId = resolveTagSignerId(tag);
          if (!signerId) continue;
          const key = `${signerId}:${tag.fieldType}`;
          const bucket = map.get(key) ?? [];
          bucket.push(tag);
          map.set(key, bucket);
        }
        return map;
      };
      const preTagsByBucket = bucketTags(preMergeTemplateTags);
      const tagsByBucket = bucketTags(input.detectedTags);

      let fieldsQ = ctx.trx
        .selectFrom('ludy_sign.field as f')
        .select(['f.id', 'f.signer_id', 'f.field_type', 'f.page_number', 'f.x_norm', 'f.y_norm', 'f.w_norm', 'f.h_norm'])
        .where('f.org_id', '=', ctx.orgId)
        .where('f.envelope_id', '=', row.id);
      if (targetDoc) {
        fieldsQ = fieldsQ.where((eb) =>
          eb.or([eb('f.document_id', '=', targetDoc.id), eb('f.document_id', 'is', null)]),
        );
      }
      const docFields = await fieldsQ
        .orderBy('f.page_number', 'asc')
        .orderBy('f.y_norm', 'asc')
        .orderBy('f.x_norm', 'asc')
        .orderBy('f.id', 'asc')
        .forUpdate('f')
        .execute();

      const plannedUpdates: Array<{
        id: string;
        page_number: number;
        x_norm: string;
        y_norm: string;
        w_norm: string;
        h_norm: string;
      }> = [];
      const consumedPreIdx = new Map<string, Set<number>>();
      let oobFieldDetected = false;
      let missingTagDetected = false;
      for (const field of docFields) {
        let effectivePage = field.page_number;
        if (preMergeTemplateTags.length > 0) {
          const bucketKey = `${field.signer_id}:${field.field_type}`;
          const preBucket = preTagsByBucket.get(bucketKey) ?? [];
          const postBucket = tagsByBucket.get(bucketKey) ?? [];
          const used = consumedPreIdx.get(bucketKey) ?? new Set<number>();
          const fx = Number(field.x_norm);
          const fy = Number(field.y_norm);
          const fw = Number(field.w_norm);
          const fh = Number(field.h_norm);
          const matchedPreIdx = preBucket.findIndex(
            (preTag, idx) =>
              !used.has(idx) &&
              preTag.pageNumber === field.page_number &&
              Math.abs(preTag.xNorm - fx) <= 0.002 &&
              Math.abs(preTag.yNorm - fy) <= 0.002 &&
              Math.abs(preTag.wNorm - fw) <= 0.002 &&
              Math.abs(preTag.hNorm - fh) <= 0.002,
          );
          if (matchedPreIdx >= 0) {
            used.add(matchedPreIdx);
            consumedPreIdx.set(bucketKey, used);
            const matchedPostTag = postBucket[matchedPreIdx];
            if (!matchedPostTag || postBucket.length < preBucket.length) {
              missingTagDetected = true;
              break;
            }
            effectivePage = matchedPostTag.pageNumber;
            const changed =
              matchedPostTag.pageNumber !== field.page_number ||
              Math.abs(matchedPostTag.xNorm - fx) > 0.0001 ||
              Math.abs(matchedPostTag.yNorm - fy) > 0.0001 ||
              Math.abs(matchedPostTag.wNorm - fw) > 0.0001 ||
              Math.abs(matchedPostTag.hNorm - fh) > 0.0001;
            if (changed) {
              plannedUpdates.push({
                id: field.id,
                page_number: matchedPostTag.pageNumber,
                x_norm: formatSignMicroNorm(toSignMicroNorm(matchedPostTag.xNorm)),
                y_norm: formatSignMicroNorm(toSignMicroNorm(matchedPostTag.yNorm)),
                w_norm: formatSignMicroNorm(toSignMicroNorm(matchedPostTag.wNorm)),
                h_norm: formatSignMicroNorm(toSignMicroNorm(matchedPostTag.hNorm)),
              });
            }
          }
        }
        if (effectivePage > input.pageCount) {
          oobFieldDetected = true;
          break;
        }
      }

      const shouldAutoFinalizeDirect =
        row.direct_link_id !== null &&
        otherPendingMergeDocs.length === 0 &&
        siblingDocs.every((d) => d.inspect_status === 'passed');
      const isExpiredDuringMerge =
        row.expires_at !== null && new Date(row.expires_at).getTime() <= ctx.now.getTime();
      let waitingSigners: Array<{
        id: string;
        routing_order: number;
        signer_role: string;
        status: string;
        user_id: string | null;
      }> = [];
      let missingRequiredSigner = false;

      if (!missingTagDetected && !oobFieldDetected && shouldAutoFinalizeDirect && !isExpiredDuringMerge) {
        const requiredSignerIds = Array.isArray(createdPayload.requiredSignerIds)
          ? createdPayload.requiredSignerIds.filter((id): id is string => typeof id === 'string')
          : [];
        waitingSigners = await ctx.trx
          .selectFrom('ludy_sign.signer')
          .select(['id', 'routing_order', 'signer_role', 'status', 'user_id'])
          .where('org_id', '=', ctx.orgId)
          .where('envelope_id', '=', row.id)
          .where('signer_role', '!=', 'cc')
          .where('status', '=', 'waiting')
          .orderBy('routing_order', 'asc')
          .orderBy('created_at', 'asc')
          .orderBy('id', 'asc')
          .forUpdate()
          .execute();
        const waitingIds = new Set(waitingSigners.map((s) => s.id));
        missingRequiredSigner =
          waitingSigners.length === 0 || requiredSignerIds.some((id) => !waitingIds.has(id));
        if (!missingRequiredSigner) {
          const fixedUserIds = Array.from(
            new Set(waitingSigners.map((s) => s.user_id).filter((uid): uid is string => uid !== null)),
          );
          for (const uid of fixedUserIds) {
            const { rows: writerOkRows } = await sql<{ ok: boolean }>`
              SELECT ludy_sign.signer_token_writer_allowed(${ctx.orgId}::uuid, ${uid}::uuid) AS ok
            `.execute(ctx.trx);
            if (!writerOkRows[0]?.ok) {
              missingRequiredSigner = true;
              break;
            }
          }
        }
      }

      if (missingTagDetected || oobFieldDetected || missingRequiredSigner) {
        const failErr = missingTagDetected
          ? 'SIGN_TAG_MISSING_AFTER_MERGE: Merged document is missing signing tag anchor(s) required for field re-anchoring'
          : oobFieldDetected
            ? `SIGN_FIELD_OUT_OF_BOUNDS: Merged document page count (${input.pageCount}) places fields out of bounds`
            : 'SIGN_INTAKE_SIGNERS_MISSING: Required intake signers changed or erased before send';
        if (targetDoc) {
          await ctx.trx
            .updateTable('ludy_sign.envelope_document')
            .set({
              inspect_status: 'failed',
              inspect_error: failErr,
              page_count: null,
              page_dimensions_json: null,
              detected_tags_json: null,
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', targetDoc.id)
            .execute();
          await ctx.trx
            .updateTable('ludy_sign.envelope')
            .set({
              ...(clearPendingMergeValues ? { pending_merge_values_json: null } : {}),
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
              inspect_status: 'failed',
              inspect_error: failErr,
              page_count: null,
              page_dimensions_json: null,
              detected_tags_json: null,
              pending_merge_values_json: null,
              version: nextVersion,
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', row.id)
            .execute();
        }
        if (missingRequiredSigner) {
          await sql`SELECT ludy_sign.revoke_envelope_tokens(${row.id}::uuid)`.execute(ctx.trx);
        }
        await appendSigningEvent(ctx.trx, {
          orgId: ctx.orgId,
          envelopeId: row.id,
          eventType: 'document_inspect_failed',
          actorType: 'system',
          actorLabel: actorLabelOfCtx(ctx),
          documentSha256: input.sha256,
          payloadJson: {
            ...(targetDoc ? { documentId: targetDoc.id, docIndex: targetDoc.doc_index } : {}),
            mergedFromDocxSha256: input.sourceDocxSha256,
            error: failErr,
          },
          occurredAt: ctx.now,
        });
        if (row.bulk_send_id !== null) {
          await ctx.emit('sign.bulk.recipient_ready', {
            bulkSendId: row.bulk_send_id,
            envelopeId: row.id,
            outcome: 'failed',
          });
        }
        ctx.audit({
          envelopeId: row.id,
          ...(targetDoc ? { documentId: targetDoc.id } : {}),
          inspectStatus: 'failed',
          mergedFromDocxSha256: input.sourceDocxSha256,
        });
        return {
          envelopeId: row.id,
          ...(targetDoc ? { documentId: targetDoc.id } : {}),
          inspectStatus: 'failed' as const,
          pageCount: null,
        };
      }

      if (targetDoc) {
        await ctx.trx
          .updateTable('ludy_sign.envelope_document')
          .set({
            file_id: input.fileId,
            storage_key: input.storageKey,
            generation: input.generation,
            source_sha256: input.sha256,
            inspect_status: 'passed',
            inspect_error: null,
            page_count: input.pageCount,
            page_dimensions_json: JSON.stringify(input.pageDimensions),
            detected_tags_json: JSON.stringify(input.detectedTags),
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', targetDoc.id)
          .execute();

        await ctx.trx
          .updateTable('ludy_sign.envelope')
          .set({
            ...(targetDoc.doc_index === 1
              ? {
                  source_file_id: input.fileId,
                  source_storage_key: input.storageKey,
                  source_generation: input.generation,
                  source_sha256: input.sha256,
                }
              : {}),
            ...(clearPendingMergeValues ? { pending_merge_values_json: null } : {}),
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
            documentId: targetDoc.id,
            docIndex: targetDoc.doc_index,
            sourceSha256: input.sha256,
            pages: input.pages,
            now: ctx.now,
          });
        }
      } else {
        await ctx.trx
          .updateTable('ludy_sign.envelope')
          .set({
            source_file_id: input.fileId,
            source_storage_key: input.storageKey,
            source_generation: input.generation,
            source_sha256: input.sha256,
            inspect_status: 'passed',
            inspect_error: null,
            page_count: input.pageCount,
            page_dimensions_json: JSON.stringify(input.pageDimensions),
            detected_tags_json: JSON.stringify(input.detectedTags),
            pending_merge_values_json: null,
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
            sourceSha256: input.sha256,
            pages: input.pages,
            now: ctx.now,
          });
        }
      }

      if (plannedUpdates.length > 0) {
        const updatesJson = JSON.stringify(plannedUpdates);
        await sql`
          UPDATE ludy_sign.field AS f
          SET page_number = u.page_number,
              x_norm = u.x_norm,
              y_norm = u.y_norm,
              w_norm = u.w_norm,
              h_norm = u.h_norm,
              updated_at = ${ctx.now}::timestamptz
          FROM pg_catalog.jsonb_to_recordset(${updatesJson}::jsonb) AS u(
            id uuid,
            page_number integer,
            x_norm numeric,
            y_norm numeric,
            w_norm numeric,
            h_norm numeric
          )
          WHERE f.org_id = ${ctx.orgId}::uuid
            AND f.envelope_id = ${row.id}::uuid
            AND f.id = u.id
        `.execute(ctx.trx);
      }

      await appendSigningEvent(ctx.trx, {
        orgId: ctx.orgId,
        envelopeId: row.id,
        eventType: 'document_inspected',
        actorType: 'system',
        actorLabel: actorLabelOfCtx(ctx),
        documentSha256: input.sha256,
        payloadJson: {
          ...(targetDoc ? { documentId: targetDoc.id, docIndex: targetDoc.doc_index } : {}),
          mergedFromDocxSha256: input.sourceDocxSha256,
          pageCount: input.pageCount,
          detectedTagCount: input.detectedTags.length,
        },
        occurredAt: ctx.now,
      });

      // Auto-send self-serve direct-link / Public Hub intake envelopes once all packet docs pass inspection,
      // without minting a second token (r1's signing token was already minted on start).
      if (shouldAutoFinalizeDirect) {
        if (isExpiredDuringMerge) {
          await expireEnvelopeInTrx(ctx, {
            envelopeId: row.id,
            nextVersion: nextVersion + 1,
            sourceSha256: input.sha256,
            actorLabel: 'system:sign-docx-merge',
            eventPayload: {
              directLinkId: row.direct_link_id,
              reason: 'expired_during_docx_merge',
            },
          });
        } else {
          const dueIds =
            row.routing_mode === 'sequential' && waitingSigners.length > 0
              ? waitingSigners
                  .filter((s) => s.routing_order === waitingSigners[0]!.routing_order)
                  .map((s) => s.id)
              : waitingSigners.map((s) => s.id);
          if (dueIds.length > 0) {
            await ctx.trx
              .updateTable('ludy_sign.signer')
              .set({ status: 'pending', updated_at: ctx.now })
              .where('org_id', '=', ctx.orgId)
              .where('envelope_id', '=', row.id)
              .where('id', 'in', dueIds)
              .execute();
          }
          await ctx.trx
            .updateTable('ludy_sign.envelope')
            .set({
              status: 'sent',
              sent_at: ctx.now,
              version: nextVersion + 1,
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', row.id)
            .execute();
          await freezeEnvelopeDepositSnapshot(ctx, {
            envelopeId: row.id,
            sourceKind: row.source_kind,
            userId: row.created_by,
          });
          await appendSigningEvent(ctx.trx, {
            orgId: ctx.orgId,
            envelopeId: row.id,
            ...(dueIds.length === 1 ? { signerId: dueIds[0]! } : {}),
            eventType: 'envelope_sent',
            actorType: 'system',
            actorLabel: 'system:sign-docx-merge',
            documentSha256: input.sha256,
            payloadJson: {
              routingMode: row.routing_mode,
              directLinkId: row.direct_link_id,
              activeSignerIds: dueIds,
            },
            occurredAt: ctx.now,
          });
          await enqueueSignWebhookEvent(ctx, {
            envelopeId: row.id,
            eventType: 'sign.envelope.sent',
            status: 'sent',
            occurredAt: ctx.now,
          });
        }
      }

      if (
        row.bulk_send_id !== null &&
        otherPendingMergeDocs.length === 0 &&
        siblingDocs.every((d) => d.inspect_status === 'passed')
      ) {
        await ctx.emit('sign.bulk.recipient_ready', {
          bulkSendId: row.bulk_send_id,
          envelopeId: row.id,
          outcome: 'passed',
        });
      }

      ctx.audit({
        envelopeId: row.id,
        ...(targetDoc ? { documentId: targetDoc.id } : {}),
        inspectStatus: 'passed',
        pageCount: input.pageCount,
        detectedTagCount: input.detectedTags.length,
        mergedFromDocxSha256: input.sourceDocxSha256,
      });
      return {
        envelopeId: row.id,
        ...(targetDoc ? { documentId: targetDoc.id } : {}),
        inspectStatus: 'passed' as const,
        pageCount: input.pageCount,
      };
    }

    if (targetDoc) {
      await ctx.trx
        .updateTable('ludy_sign.envelope_document')
        .set({
          inspect_status: 'failed',
          inspect_error: input.error,
          detected_tags_json: null,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', targetDoc.id)
        .execute();
      await ctx.trx
        .updateTable('ludy_sign.envelope')
        .set({
          ...(clearPendingMergeValues ? { pending_merge_values_json: null } : {}),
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
          inspect_status: 'failed',
          inspect_error: input.error,
          page_count: null,
          page_dimensions_json: null,
          detected_tags_json: null,
          pending_merge_values_json: null,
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
      eventType: 'document_inspect_failed',
      actorType: 'system',
      actorLabel: actorLabelOfCtx(ctx),
      documentSha256: row.source_sha256,
      payloadJson: {
        ...(targetDoc ? { documentId: targetDoc.id, docIndex: targetDoc.doc_index } : {}),
        mergedFromDocxSha256: input.sourceDocxSha256,
        error: input.error,
      },
      occurredAt: ctx.now,
    });
    if (row.bulk_send_id !== null) {
      await ctx.emit('sign.bulk.recipient_ready', {
        bulkSendId: row.bulk_send_id,
        envelopeId: row.id,
        outcome: 'failed',
      });
    }
    ctx.audit({
      envelopeId: row.id,
      ...(targetDoc ? { documentId: targetDoc.id } : {}),
      inspectStatus: 'failed',
      mergedFromDocxSha256: input.sourceDocxSha256,
    });
    return {
      envelopeId: row.id,
      ...(targetDoc ? { documentId: targetDoc.id } : {}),
      inspectStatus: 'failed' as const,
      pageCount: null,
    };
  },
});

const templateSharedSummarySet = defineCommand({
  name: 'sign.template.shared_summary_set',
  input: z.strictObject({
    templateId: zId,
    shareSummaryWithSigners: z.boolean(),
    sharedSummary: zSignSharedSummary.nullable(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: SIGN_WRITERS,
  target: templateTarget,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'template', [
      'share_summary_with_signers',
      'shared_summary_json',
      'version',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input) => {
    const userId = userIdOf(ctx);
    const row = await lockTemplate(ctx, input.templateId);
    assertTemplateEditable(row.status);
    if (ctx.role !== 'owner' && ctx.role !== 'admin' && row.created_by !== userId) {
      throw new DomainError(
        'SIGN_FORBIDDEN',
        403,
        'Only the template creator, organization owner, or admin can update the counterparty summary',
      );
    }

    const cleanSummary = sanitizeSharedSummaryForWrite(input.sharedSummary, row.page_count);
    if (input.shareSummaryWithSigners && cleanSummary === null) {
      throw new DomainError('VALIDATION', 422, 'sharedSummary is required when shareSummaryWithSigners is true');
    }

    const nextVersion = row.version + 1;
    await ctx.trx
      .updateTable('ludy_sign.template')
      .set({
        share_summary_with_signers: input.shareSummaryWithSigners,
        shared_summary_json: cleanSummary ? JSON.stringify(cleanSummary) : null,
        version: nextVersion,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    ctx.audit({
      templateId: row.id,
      shareSummaryWithSigners: input.shareSummaryWithSigners,
      keyTermCount: cleanSummary?.keyTerms.length ?? 0,
      version: nextVersion,
    });

    return {
      templateId: row.id,
      shareSummaryWithSigners: input.shareSummaryWithSigners,
      sharedSummary: cleanSummary,
      version: nextVersion,
    };
  },
});

const docxMergePayload = defineQuery({
  name: 'sign.docx_merge.payload',
  input: z.strictObject({ envelopeId: zId, documentId: zId.optional() }),
  access: 'system',
  handler: async (
    ctx,
    input,
  ): Promise<{
    inspectStatus: string;
    pendingMergeValues: Record<string, string>;
    pendingMergeTables?: Record<string, Array<Record<string, string>>> | undefined;
  }> => {
    assertSystemQuery(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select(['id', 'inspect_status', 'pending_merge_values_json'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .executeTakeFirst();
    if (!row) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    }
    let effectiveInspectStatus = row.inspect_status;
    if (input.documentId) {
      const targetDoc = await ctx.trx
        .selectFrom('ludy_sign.envelope_document')
        .select(['inspect_status'])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', row.id)
        .where('id', '=', input.documentId)
        .executeTakeFirst();
      if (!targetDoc) {
        throw new DomainError('SIGN_DOCUMENT_NOT_FOUND', 404, 'Envelope document not found');
      }
      effectiveInspectStatus = targetDoc.inspect_status;
    }
    const raw = row.pending_merge_values_json;
    const pendingMergeValues: Record<string, string> = {};
    let pendingMergeTables: Record<string, Array<Record<string, string>>> | undefined;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const record = raw as Record<string, unknown>;
      for (const [k, v] of Object.entries(record)) {
        if (typeof v === 'string') {
          pendingMergeValues[k] = v;
        }
      }
      const rawTables = record.__tables;
      if (rawTables && typeof rawTables === 'object' && !Array.isArray(rawTables)) {
        const extractedTables: Record<string, Array<Record<string, string>>> = {};
        for (const [tableKey, tableRows] of Object.entries(rawTables as Record<string, unknown>)) {
          if (!Array.isArray(tableRows)) continue;
          const cleanRows: Array<Record<string, string>> = [];
          for (const item of tableRows) {
            if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
            const cleanRow: Record<string, string> = {};
            for (const [colKey, colVal] of Object.entries(item as Record<string, unknown>)) {
              if (typeof colVal === 'string') {
                cleanRow[colKey] = colVal;
              }
            }
            cleanRows.push(cleanRow);
          }
          extractedTables[tableKey] = cleanRows;
        }
        if (Object.keys(extractedTables).length > 0) {
          pendingMergeTables = extractedTables;
        }
      }
    }
    return {
      inspectStatus: effectiveInspectStatus,
      pendingMergeValues,
      ...(pendingMergeTables ? { pendingMergeTables } : {}),
    };
  },
});


export const templateListStarters = defineQuery({
  name: 'sign.template.list_starters',
  input: zSignTemplateListStartersInput,
  access: SIGN_READERS,
  handler: async (ctx, input) => {
    assertUserQuery(ctx);
    return {
      items: listVnSmeStarterTemplates(input.category),
    };
  },
});

export const templateInstallStarter = defineCommand({
  name: 'sign.template.install_starter',
  input: zSignTemplateInstallStarterCommandInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: SIGN_WRITERS,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'template', [
      'org_id',
      'title',
      'description',
      'routing_mode',
      'allow_delegation',
      'subject',
      'message',
      'expires_in_hours',
      'source_file_id',
      'source_storage_key',
      'source_generation',
      'source_sha256',
      'inspect_status',
      'page_count',
      'page_dimensions_json',
      'detected_tags_json',
      'share_summary_with_signers',
      'shared_summary_json',
      'source_docx_file_id',
      'source_docx_storage_key',
      'source_docx_generation',
      'source_docx_sha256',
      'merge_variables_json',
      'approval_mode',
      'status',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'template_document', [
      'org_id',
      'template_id',
      'doc_index',
      'title',
      'file_id',
      'storage_key',
      'generation',
      'source_sha256',
      'source_docx_file_id',
      'source_docx_storage_key',
      'source_docx_generation',
      'source_docx_sha256',
      'merge_variables_json',
      'inspect_status',
      'page_count',
      'page_dimensions_json',
      'detected_tags_json',
      'created_at',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'template_role', [
      'org_id',
      'template_id',
      'role_key',
      'signer_role',
      'role_label',
      'routing_order',
      'delivery_mode',
      'require_email_otp',
      'fixed_user_id',
      'created_at',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'template_field', [
      'org_id',
      'template_id',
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
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input) => {
    const userId = userIdOf(ctx);
    const starter = getVnSmeStarterTemplate(input.key);
    const file = await requireSignSourceFile(ctx, input.sourceFileId);
    await assertNonConfidentialTemplateFile(
      ctx,
      file.id,
      'Confidential HR contract or meeting minutes documents cannot be used as starter template sources',
    );

    const rendered = computeVnSmeStarterLayout(input.key, input.variableValues ?? {}, {
      title: input.title,
    });
    const reused = await findPassedInspectForFile(ctx, file);
    const inspectStatus: 'pending' | 'passed' = reused ? 'passed' : 'pending';
    const desiredStatus = input.status ?? 'draft';
    if (desiredStatus === 'active' && inspectStatus !== 'passed') {
      throw new DomainError(
        'SIGN_TEMPLATE_NOT_INSPECTED',
        409,
        'Source PDF must pass inspection before activating a template',
      );
    }

    const serializeJson = (v: unknown): string | null =>
      v === null || v === undefined ? null : typeof v === 'string' ? v : JSON.stringify(v);

    const tpl = await ctx.trx
      .insertInto('ludy_sign.template')
      .values({
        org_id: ctx.orgId,
        title: rendered.title,
        description: starter.description,
        routing_mode: 'parallel',
        approval_mode: 'sequential',
        allow_delegation: false,
        subject: null,
        message: null,
        expires_in_hours: null,
        source_file_id: file.id,
        source_storage_key: file.storage_key,
        source_generation: file.generation,
        source_sha256: file.sha256,
        source_docx_file_id: null,
        source_docx_storage_key: null,
        source_docx_generation: null,
        source_docx_sha256: null,
        merge_variables_json: '[]',
        inspect_status: inspectStatus,
        page_count: reused ? reused.pageCount : null,
        page_dimensions_json: reused ? serializeJson(reused.pageDimensionsJson) : null,
        detected_tags_json: reused ? serializeJson(reused.detectedTagsJson) : null,
        share_summary_with_signers: false,
        shared_summary_json: null,
        status: desiredStatus,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id', 'status', 'inspect_status', 'version'])
      .executeTakeFirstOrThrow();

    await ctx.trx
      .insertInto('ludy_sign.template_document')
      .values({
        org_id: ctx.orgId,
        template_id: tpl.id,
        doc_index: 1,
        title: rendered.title,
        file_id: file.id,
        storage_key: file.storage_key,
        generation: file.generation,
        source_sha256: file.sha256,
        source_docx_file_id: null,
        source_docx_storage_key: null,
        source_docx_generation: null,
        source_docx_sha256: null,
        merge_variables_json: '[]',
        inspect_status: inspectStatus,
        page_count: reused ? reused.pageCount : null,
        page_dimensions_json: reused ? serializeJson(reused.pageDimensionsJson) : null,
        detected_tags_json: reused ? serializeJson(reused.detectedTagsJson) : null,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .execute();

    const insertedRoles = await ctx.trx
      .insertInto('ludy_sign.template_role')
      .values(
        starter.roles.map((r, idx) => ({
          org_id: ctx.orgId,
          template_id: tpl.id,
          role_key: r.roleKey,
          signer_role: 'signer' as const,
          role_label: r.roleLabel,
          routing_order: idx + 1,
          delivery_mode: 'link' as const,
          require_email_otp: false,
          fixed_user_id: null,
          created_at: ctx.now,
          updated_at: ctx.now,
        })),
      )
      .returning(['id', 'role_key'])
      .execute();

    const roleIdByKey = new Map(insertedRoles.map((r) => [r.role_key, r.id]));

    await ctx.trx
      .insertInto('ludy_sign.template_field')
      .values(
        rendered.preplacedFields.map((f) => {
          const templateRoleId = roleIdByKey.get(f.roleKey);
          if (!templateRoleId) {
            throw new DomainError('SIGN_INVALID_ROLE', 422, `Missing starter template role ${f.roleKey}`);
          }
          return {
            org_id: ctx.orgId,
            template_id: tpl.id,
            template_role_id: templateRoleId,
            doc_index: 1,
            field_type: f.fieldType,
            page_number: f.pageNumber,
            x_norm: formatSignMicroNorm(toSignMicroNorm(f.xNorm)),
            y_norm: formatSignMicroNorm(toSignMicroNorm(f.yNorm)),
            w_norm: formatSignMicroNorm(toSignMicroNorm(f.wNorm)),
            h_norm: formatSignMicroNorm(toSignMicroNorm(f.hNorm)),
            label: f.label,
            required: f.required,
            font_size_pt: f.fontSizePt ?? null,
            options_json: null,
            field_key: null,
            condition_json: null,
            formula_json: null,
            validation_json: null,
            created_at: ctx.now,
            updated_at: ctx.now,
          };
        }),
      )
      .execute();

    if (inspectStatus === 'pending') {
      await ctx.emit('sign.template.inspect_queued', { templateId: tpl.id });
    }
    ctx.audit({
      templateId: tpl.id,
      starterKey: starter.key,
      sourceFileId: file.id,
      rolesCount: insertedRoles.length,
      fieldsCount: rendered.preplacedFields.length,
    });

    return {
      templateId: tpl.id,
      starterKey: starter.key,
      title: rendered.title,
      sourceFileId: file.id,
      version: tpl.version,
      rolesCount: insertedRoles.length,
      fieldsCount: rendered.preplacedFields.length,
      pageCount: rendered.pageCount,
      variableCount: starter.variables.length,
      blankVariables: rendered.blankVariables,
      blankClauses: rendered.blankClauses,
    };
  },
});

const PARTY_VI_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/**
 * Generates a clean, PII-free reusable role label for a template role cloned from an envelope (#12008).
 * Never echoes signer names, emails, phones, or ad-hoc envelope role labels.
 */
export function buildGenericReusableRoleLabel(
  index: number,
  signerRole: string,
  style: SignTemplateRoleLabelStyle = 'party_vi',
): string {
  const safeIndex = Math.max(0, Math.floor(index));
  if (signerRole === 'cc') {
    return style === 'signer_en' ? `CC ${safeIndex + 1}` : `Người nhận bản sao ${safeIndex + 1}`;
  }
  if (signerRole === 'approver') {
    return style === 'signer_en' ? `Approver ${safeIndex + 1}` : `Người phê duyệt ${safeIndex + 1}`;
  }
  if (style === 'signer_en') {
    return `Signer ${safeIndex + 1}`;
  }
  const letter = safeIndex < PARTY_VI_LETTERS.length ? PARTY_VI_LETTERS[safeIndex] : null;
  return letter ? `Bên ${letter}` : `Bên ${safeIndex + 1}`;
}

export const templateCreateFromEnvelope = defineCommand({
  name: 'sign.template.create_from_envelope',
  input: zSignTemplateCreateFromEnvelopeInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: SIGN_WRITERS,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'template', [
      'org_id',
      'title',
      'description',
      'routing_mode',
      'allow_delegation',
      'subject',
      'message',
      'expires_in_hours',
      'source_file_id',
      'source_storage_key',
      'source_generation',
      'source_sha256',
      'inspect_status',
      'page_count',
      'page_dimensions_json',
      'detected_tags_json',
      'share_summary_with_signers',
      'shared_summary_json',
      'merge_variables_json',
      'approval_mode',
      'status',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'template_document', [
      'org_id',
      'template_id',
      'doc_index',
      'title',
      'file_id',
      'storage_key',
      'generation',
      'source_sha256',
      'merge_variables_json',
      'inspect_status',
      'page_count',
      'page_dimensions_json',
      'detected_tags_json',
      'created_at',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'template_role', [
      'org_id',
      'template_id',
      'role_key',
      'signer_role',
      'role_label',
      'routing_order',
      'delivery_mode',
      'require_email_otp',
      'fixed_user_id',
      'created_at',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'template_field', [
      'org_id',
      'template_id',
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
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input) => {
    const userId = userIdOf(ctx);
    const env = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select([
        'id',
        'title',
        'status',
        'source_kind',
        'source_id',
        'parent_envelope_id',
        'created_by',
        'retained_org_visible',
        'retained_reader_ids',
        'routing_mode',
        'allow_delegation',
        'pending_merge_values_json',
        'source_file_id',
        'source_storage_key',
        'source_generation',
        'source_sha256',
        'inspect_status',
        'page_count',
        'page_dimensions_json',
        'detected_tags_json',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .forShare()
      .executeTakeFirst();

    if (!env) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Source envelope not found');
    }

    // Strict confidentiality boundary: unauthorized callers get 404 (no existence oracle);
    // even authorized callers cannot leak confidential HR contracts or meeting minutes into org-wide templates.
    assertCanAccessEnvelopeRow(ctx, env, 'Source envelope not found');
    await assertCanAccessMeetingMinutesEnvelopeRow(ctx, env, 'Source envelope not found');
    if (env.source_kind === 'hr_contract' || env.source_kind === 'meeting_minutes') {
      throw new DomainError(
        'SIGN_FORBIDDEN',
        403,
        'Confidential HR contract or meeting minutes envelopes cannot be converted into organization-wide templates',
      );
    }

    if (env.source_kind === 'external_archived') {
      throw new DomainError(
        'SIGN_EXTERNAL_ARCHIVE_UNSUPPORTED',
        409,
        'Externally archived signed contracts already contain baked-in signatures and cannot be converted into reusable templates',
      );
    }

    if (
      env.source_kind === 'crm_quote' ||
      env.source_kind === 'crm_order' ||
      env.source_kind === 'project_acceptance'
    ) {
      throw new DomainError(
        'SIGN_MERGED_ENVELOPE_CONTAINS_VALUES',
        409,
        'Envelopes generated from quotes, orders, or project acceptances contain customer-specific values in the PDF and cannot be converted into reusable templates',
      );
    }

    if (
      env.status !== 'draft' &&
      env.status !== 'sent' &&
      env.status !== 'in_progress' &&
      env.status !== 'completed'
    ) {
      throw new DomainError(
        'SIGN_ENVELOPE_NOT_ACTIVE',
        409,
        'Only draft, sent, in progress, or completed envelopes can be saved as a reusable template',
      );
    }

    if (env.pending_merge_values_json !== null) {
      throw new DomainError(
        'SIGN_DOCX_MERGE_PENDING',
        409,
        'Envelope Word merge is still in progress; duplicate the source template instead',
      );
    }

    const createdEvt = await ctx.trx
      .selectFrom('ludy_sign.signing_event')
      .select(['payload_json'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .where('event_type', '=', 'envelope_created')
      .orderBy('seq', 'asc')
      .limit(1)
      .executeTakeFirst();
    const createdPayload = createdEvt?.payload_json as {
      pendingDocxMerge?: unknown;
      duplicatedFromEnvelopeId?: unknown;
    } | null | undefined;
    if (createdPayload?.pendingDocxMerge === true) {
      throw new DomainError(
        'SIGN_MERGED_ENVELOPE_CONTAINS_VALUES',
        409,
        'Envelopes generated from Word merge templates contain filled counterparty values in the PDF; duplicate the source template instead',
      );
    }

    // Walk duplicatedFromEnvelopeId and parent_envelope_id lineage (depth cap 8, cycle guard) so
    // duplicating a merged/quote/order/acceptance/external_archived envelope and editing its pages
    // (which rotates file_id/sha256) cannot bypass the non-reusable PDF guards.
    const visitedAncestors = new Set<string>([env.id]);
    const ancestorQueue: string[] = [];
    if (typeof createdPayload?.duplicatedFromEnvelopeId === 'string') {
      ancestorQueue.push(createdPayload.duplicatedFromEnvelopeId);
    }
    if (env.parent_envelope_id) {
      ancestorQueue.push(env.parent_envelope_id);
    }
    for (let depth = 0; depth < 8 && ancestorQueue.length > 0; depth += 1) {
      const nextIds = ancestorQueue.splice(0, ancestorQueue.length).filter((aid) => !visitedAncestors.has(aid));
      if (nextIds.length === 0) break;
      for (const aid of nextIds) visitedAncestors.add(aid);

      const ancRows = await ctx.trx
        .selectFrom('ludy_sign.envelope')
        .select(['id', 'source_kind', 'parent_envelope_id', 'pending_merge_values_json'])
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', nextIds)
        .execute();
      for (const anc of ancRows) {
        if (anc.source_kind === 'hr_contract' || anc.source_kind === 'meeting_minutes') {
          throw new DomainError(
            'SIGN_FORBIDDEN',
            403,
            'Confidential HR contract or meeting minutes envelopes cannot be converted into organization-wide templates',
          );
        }
        if (anc.source_kind === 'external_archived') {
          throw new DomainError(
            'SIGN_EXTERNAL_ARCHIVE_UNSUPPORTED',
            409,
            'Externally archived signed contracts already contain baked-in signatures and cannot be converted into reusable templates',
          );
        }
        if (
          anc.source_kind === 'crm_quote' ||
          anc.source_kind === 'crm_order' ||
          anc.source_kind === 'project_acceptance'
        ) {
          throw new DomainError(
            'SIGN_MERGED_ENVELOPE_CONTAINS_VALUES',
            409,
            'Envelopes generated from quotes, orders, or project acceptances contain customer-specific values in the PDF and cannot be converted into reusable templates',
          );
        }
        if (anc.pending_merge_values_json !== null) {
          throw new DomainError(
            'SIGN_DOCX_MERGE_PENDING',
            409,
            'Envelope Word merge is still in progress; duplicate the source template instead',
          );
        }
        if (anc.parent_envelope_id && !visitedAncestors.has(anc.parent_envelope_id)) {
          ancestorQueue.push(anc.parent_envelope_id);
        }
      }

      const ancEvents = await ctx.trx
        .selectFrom('ludy_sign.signing_event')
        .select(['envelope_id', 'payload_json'])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', 'in', nextIds)
        .where('event_type', '=', 'envelope_created')
        .execute();
      for (const ev of ancEvents) {
        const pl = ev.payload_json as {
          pendingDocxMerge?: unknown;
          duplicatedFromEnvelopeId?: unknown;
        } | null | undefined;
        if (pl?.pendingDocxMerge === true) {
          throw new DomainError(
            'SIGN_MERGED_ENVELOPE_CONTAINS_VALUES',
            409,
            'Envelopes generated from Word merge templates contain filled counterparty values in the PDF; duplicate the source template instead',
          );
        }
        if (typeof pl?.duplicatedFromEnvelopeId === 'string' && !visitedAncestors.has(pl.duplicatedFromEnvelopeId)) {
          ancestorQueue.push(pl.duplicatedFromEnvelopeId);
        }
      }
    }
    if (ancestorQueue.some((aid) => !visitedAncestors.has(aid))) {
      throw new DomainError(
        'SIGN_ENVELOPE_LINEAGE_DEPTH_EXCEEDED',
        409,
        'Source envelope lineage exceeds the maximum inspection depth and cannot be converted into a reusable template',
      );
    }

    const roleLabelStyle: SignTemplateRoleLabelStyle = input.roleLabelStyle ?? 'party_vi';
    // Never echo env.title by default because envelope titles frequently include counterparty names.
    const resolvedTitle =
      input.title?.trim() ||
      (roleLabelStyle === 'signer_en' ? 'Reusable signing template' : 'Mẫu ký dùng lại');
    const neutralDocTitle = (docIndex: number): string =>
      roleLabelStyle === 'signer_en' ? `Document ${docIndex}` : `Tài liệu ${docIndex}`;

    interface ClonedDocSeed {
      docIndex: number;
      title: string;
      fileId: string;
      storageKey: string;
      generation: string;
      sourceSha256: string;
      inspectStatus: 'pending' | 'passed';
      pageCount: number | null;
      pageDimensionsJson: unknown;
      detectedTagsJson: unknown;
    }

    const envDocs = await ctx.trx
      .selectFrom('ludy_sign.envelope_document')
      .select([
        'id',
        'doc_index',
        'title',
        'file_id',
        'storage_key',
        'generation',
        'source_sha256',
        'inspect_status',
        'page_count',
        'page_dimensions_json',
        'detected_tags_json',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .orderBy('doc_index', 'asc')
      .orderBy('id', 'asc')
      .limit(SIGN_MAX_PACKET_DOCS + 1)
      .forShare()
      .execute();

    if (envDocs.length > SIGN_MAX_PACKET_DOCS) {
      throw new DomainError(
        'SIGN_PACKET_DOC_LIMIT',
        422,
        `A template bundle can contain at most ${SIGN_MAX_PACKET_DOCS} documents`,
      );
    }

    const docSeeds: ClonedDocSeed[] = [];
    const envDocIdToDocIndex = new Map<string, number>();
    let allPassed = true;
    let totalPages = 0;

    if (envDocs.length > 0) {
      for (let idx = 0; idx < envDocs.length; idx += 1) {
        const ed = envDocs[idx]!;
        if (ed.inspect_status === 'failed') {
          throw new DomainError('SIGN_INSPECT_FAILED', 409, 'Source envelope PDF inspection failed');
        }
        await assertNonConfidentialTemplateFile(
          ctx,
          ed.file_id,
          'Confidential HR contract or meeting minutes documents cannot be converted into organization-wide templates',
        );
        const docIndex = idx + 1;
        envDocIdToDocIndex.set(ed.id, docIndex);
        const passed = ed.inspect_status === 'passed' && ed.page_count !== null;
        const reused = passed
          ? {
              pageCount: ed.page_count!,
              pageDimensionsJson: ed.page_dimensions_json,
              detectedTagsJson: ed.detected_tags_json,
            }
          : await findPassedInspectForFile(ctx, {
              id: ed.file_id,
              storage_key: ed.storage_key,
              generation: ed.generation,
              sha256: ed.source_sha256,
            });
        if (!reused) {
          allPassed = false;
        } else {
          totalPages += reused.pageCount;
        }
        docSeeds.push({
          docIndex,
          title: neutralDocTitle(docIndex),
          fileId: ed.file_id,
          storageKey: ed.storage_key,
          generation: ed.generation,
          sourceSha256: ed.source_sha256,
          inspectStatus: reused ? 'passed' : 'pending',
          pageCount: reused ? reused.pageCount : null,
          pageDimensionsJson: reused ? reused.pageDimensionsJson : null,
          detectedTagsJson: reused ? reused.detectedTagsJson : null,
        });
      }
      if (allPassed && totalPages > SIGN_MAX_PAGES) {
        throw new DomainError(
          'SIGN_PAGE_LIMIT_EXCEEDED',
          422,
          `Total template pages (${totalPages}) exceed ${SIGN_MAX_PAGES} page limit`,
        );
      }
    } else {
      if (!env.source_file_id || !env.source_storage_key || !env.source_generation) {
        throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Source envelope PDF not found');
      }
      if (env.inspect_status === 'failed') {
        throw new DomainError('SIGN_INSPECT_FAILED', 409, 'Source envelope PDF inspection failed');
      }
      await assertNonConfidentialTemplateFile(
        ctx,
        env.source_file_id,
        'Confidential HR contract or meeting minutes documents cannot be converted into organization-wide templates',
      );
      const baseFile = {
        id: env.source_file_id,
        storage_key: env.source_storage_key,
        generation: env.source_generation,
        sha256: env.source_sha256,
      };
      const passed = env.inspect_status === 'passed' && env.page_count !== null;
      const reused = passed
        ? {
            pageCount: env.page_count!,
            pageDimensionsJson: env.page_dimensions_json,
            detectedTagsJson: env.detected_tags_json,
          }
        : await findPassedInspectForFile(ctx, baseFile);
      if (!reused) {
        allPassed = false;
      } else {
        totalPages = reused.pageCount;
        if (totalPages > SIGN_MAX_PAGES) {
          throw new DomainError(
            'SIGN_PAGE_LIMIT_EXCEEDED',
            422,
            `Total template pages (${totalPages}) exceed ${SIGN_MAX_PAGES} page limit`,
          );
        }
      }
      docSeeds.push({
        docIndex: 1,
        title: neutralDocTitle(1),
        fileId: baseFile.id,
        storageKey: baseFile.storage_key,
        generation: baseFile.generation,
        sourceSha256: baseFile.sha256,
        inspectStatus: reused ? 'passed' : 'pending',
        pageCount: reused ? reused.pageCount : null,
        pageDimensionsJson: reused ? reused.pageDimensionsJson : null,
        detectedTagsJson: reused ? reused.detectedTagsJson : null,
      });
    }

    const inspectStatus: 'pending' | 'passed' = allPassed ? 'passed' : 'pending';
    const desiredStatus = input.status ?? (allPassed ? 'active' : 'draft');
    if (desiredStatus === 'active' && inspectStatus !== 'passed') {
      throw new DomainError('SIGN_TEMPLATE_NOT_INSPECTED', 409, 'Source PDF must pass inspection before template becomes active');
    }

    // Reject files that belong to any externally archived signed contract or were generated by a Word merge
    // (catches duplicated or revised envelopes that reuse a previously merged or externally signed PDF).
    const seedFileIds = Array.from(new Set(docSeeds.map((s) => s.fileId)));
    const seedSha256s = Array.from(new Set(docSeeds.map((s) => s.sourceSha256)));
    if (seedFileIds.length > 0) {
      const restrictedKinds = ['external_archived', 'crm_quote', 'crm_order', 'project_acceptance'] as const;
      const restrictedDirect = await ctx.trx
        .selectFrom('ludy_sign.envelope')
        .select(['source_kind'])
        .where('org_id', '=', ctx.orgId)
        .where('source_kind', 'in', restrictedKinds)
        .where('source_file_id', 'in', seedFileIds)
        .limit(1)
        .executeTakeFirst();
      const restrictedDoc = restrictedDirect
        ? restrictedDirect
        : await ctx.trx
            .selectFrom('ludy_sign.envelope_document as ed')
            .innerJoin('ludy_sign.envelope as e', (join) =>
              join.onRef('e.org_id', '=', 'ed.org_id').onRef('e.id', '=', 'ed.envelope_id'),
            )
            .select(['e.source_kind'])
            .where('ed.org_id', '=', ctx.orgId)
            .where('e.source_kind', 'in', restrictedKinds)
            .where('ed.file_id', 'in', seedFileIds)
            .limit(1)
            .executeTakeFirst();
      if (restrictedDoc) {
        if (restrictedDoc.source_kind === 'external_archived') {
          throw new DomainError(
            'SIGN_EXTERNAL_ARCHIVE_UNSUPPORTED',
            409,
            'Externally archived signed contracts already contain baked-in signatures and cannot be converted into reusable templates',
          );
        }
        throw new DomainError(
          'SIGN_MERGED_ENVELOPE_CONTAINS_VALUES',
          409,
          'Envelopes generated from quotes, orders, or project acceptances contain customer-specific values in the PDF and cannot be converted into reusable templates',
        );
      }
    }
    if (seedSha256s.length > 0) {
      const { rows: mergedRows } = await sql<{ found: number }>`
        SELECT 1 AS found
        FROM ludy_sign.signing_event
        WHERE org_id = ${ctx.orgId}::uuid
          AND event_type = 'document_inspected'
          AND document_sha256 = ANY(${seedSha256s}::text[])
          AND payload_json ? 'mergedFromDocxSha256'
        LIMIT 1
      `.execute(ctx.trx);
      if (mergedRows.length > 0) {
        throw new DomainError(
          'SIGN_MERGED_ENVELOPE_CONTAINS_VALUES',
          409,
          'Envelopes generated from Word merge templates contain filled counterparty values in the PDF; duplicate the source template instead',
        );
      }
    }

    const serializeJson = (v: unknown): string | null =>
      v === null || v === undefined ? null : typeof v === 'string' ? v : JSON.stringify(v);

    const firstDoc = docSeeds[0]!;
    const routingMode = input.routingMode ?? env.routing_mode;
    const tpl = await ctx.trx
      .insertInto('ludy_sign.template')
      .values({
        org_id: ctx.orgId,
        title: resolvedTitle,
        description: input.description ?? null,
        routing_mode: routingMode,
        approval_mode: 'sequential',
        allow_delegation: input.allowDelegation ?? env.allow_delegation,
        // Strictly strip envelope invite subject/message/summary to avoid leaking counterparty PII.
        subject: input.subject ?? null,
        message: input.message ?? null,
        expires_in_hours: input.expiresInHours ?? null,
        source_file_id: firstDoc.fileId,
        source_storage_key: firstDoc.storageKey,
        source_generation: firstDoc.generation,
        source_sha256: firstDoc.sourceSha256,
        merge_variables_json: '[]',
        inspect_status: inspectStatus,
        page_count: allPassed ? firstDoc.pageCount : null,
        page_dimensions_json: allPassed ? serializeJson(firstDoc.pageDimensionsJson) : null,
        detected_tags_json: allPassed ? serializeJson(firstDoc.detectedTagsJson) : null,
        share_summary_with_signers: false,
        shared_summary_json: null,
        status: desiredStatus,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id', 'status', 'inspect_status', 'version'])
      .executeTakeFirstOrThrow();

    const insertedDocs = await ctx.trx
      .insertInto('ludy_sign.template_document')
      .values(
        docSeeds.map((seed) => ({
          org_id: ctx.orgId,
          template_id: tpl.id,
          doc_index: seed.docIndex,
          title: seed.title,
          file_id: seed.fileId,
          storage_key: seed.storageKey,
          generation: seed.generation,
          source_sha256: seed.sourceSha256,
          merge_variables_json: '[]',
          inspect_status: seed.inspectStatus,
          page_count: seed.pageCount,
          page_dimensions_json: serializeJson(seed.pageDimensionsJson),
          detected_tags_json: serializeJson(seed.detectedTagsJson),
          created_at: ctx.now,
          updated_at: ctx.now,
        })),
      )
      .returning(['id', 'doc_index', 'inspect_status'])
      .execute();

    // Select structural columns plus name/email/phone ONLY in memory for scrubbing personal identifiers from field labels
    // (never persisted to template_role or returned).
    const envSigners = await ctx.trx
      .selectFrom('ludy_sign.signer')
      .select([
        'id',
        'role_key',
        'signer_role',
        'routing_order',
        'delivery_mode',
        'require_email_otp',
        'name',
        'email',
        'phone',
        'delegated_from_name',
        'delegated_from_email',
        'created_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .orderBy('routing_order', 'asc')
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .limit(SIGN_MAX_SIGNERS)
      .forShare()
      .execute();

    const SPACELESS_SCRIPT_RE =
      /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
    const SPACELESS_RUN_RE =
      /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]+/gu;
    const slugifyPii = (value: string): string =>
      value
        .normalize('NFKC')
        .replace(/[đĐ]/g, 'd')
        .normalize('NFD')
        .replace(/\p{Mn}+/gu, '')
        .normalize('NFC')
        .toLowerCase()
        .replace(SPACELESS_RUN_RE, (run) => `_${run}_`)
        .replace(/[^\p{L}\p{N}]+/gu, '_')
        .replace(/^_+|_+$/g, '');

    const piiSlugTokens = new Set<string>();
    const piiSpacelessTokens = new Set<string>();
    const piiDigitTokens: string[] = [];
    const addPiiText = (value: string | null | undefined) => {
      const slug = value ? slugifyPii(value) : '';
      if (!slug) return;
      if (Array.from(slug).length >= 2) {
        piiSlugTokens.add(slug);
        if (SPACELESS_SCRIPT_RE.test(slug)) {
          const compact = slug.replace(/_/g, '');
          if (Array.from(compact).length >= 2) {
            piiSpacelessTokens.add(compact);
          }
        }
      }
    };
    for (const s of envSigners) {
      addPiiText(s.name);
      addPiiText(s.email);
      addPiiText(s.delegated_from_name);
      addPiiText(s.delegated_from_email);
      const phoneDigits = s.phone?.replace(/\D+/g, '') ?? '';
      if (phoneDigits.length >= 7) {
        piiDigitTokens.push(phoneDigits);
        if (phoneDigits.startsWith('84') && phoneDigits.length >= 9) {
          piiDigitTokens.push(`0${phoneDigits.slice(2)}`);
        } else if (phoneDigits.startsWith('0') && phoneDigits.length >= 8) {
          piiDigitTokens.push(`84${phoneDigits.slice(1)}`);
        }
      }
    }
    const containsPii = (value: string): boolean => {
      const slug = slugifyPii(value);
      if (slug) {
        const paddedSlug = `_${slug}_`;
        for (const tok of piiSlugTokens) {
          if (paddedSlug.includes(`_${tok}_`)) {
            return true;
          }
        }
        if (piiSpacelessTokens.size > 0) {
          const compactSlug = slug.replace(/_/g, '');
          for (const tok of piiSpacelessTokens) {
            if (compactSlug.includes(tok)) {
              return true;
            }
          }
        }
      }
      const digits = value.replace(/\D+/g, '');
      return digits.length >= 7 && piiDigitTokens.some((tok) => digits.includes(tok));
    };
    const sanitizeFieldLabel = (label: string | null): string | null => {
      if (!label) return null;
      return containsPii(label) ? null : label;
    };

    const signerToTemplateRole = new Map<string, { id: string; signerRole: string; routingOrder: number }>();
    let rolesCount = 0;
    let fieldsCount = 0;
    let effectiveStatus = tpl.status;
    let strippedConditionRule = false;

    if (envSigners.length > 0) {
      let signerIdx = 0;
      let approverIdx = 0;
      let ccIdx = 0;
      const cleanRoleKeyPattern = /^r[1-9]\d*$/;
      const usedRoleKeys = new Set<string>(
        envSigners.flatMap((s) => (s.role_key && cleanRoleKeyPattern.test(s.role_key) ? [s.role_key] : [])),
      );
      let fallbackIdx = 1;
      const allocateFallbackKey = (): string => {
        while (usedRoleKeys.has(`r${fallbackIdx}`)) {
          fallbackIdx += 1;
        }
        const key = `r${fallbackIdx}`;
        usedRoleKeys.add(key);
        fallbackIdx += 1;
        return key;
      };
      const assignedKeys = new Set<string>();
      const roleValues = envSigners.map((s) => {
        let kindIndex = 0;
        if (s.signer_role === 'cc') {
          kindIndex = ccIdx;
          ccIdx += 1;
        } else if (s.signer_role === 'approver') {
          kindIndex = approverIdx;
          approverIdx += 1;
        } else {
          kindIndex = signerIdx;
          signerIdx += 1;
        }
        const roleKey =
          s.role_key && cleanRoleKeyPattern.test(s.role_key) && !assignedKeys.has(s.role_key)
            ? s.role_key
            : allocateFallbackKey();
        assignedKeys.add(roleKey);
        return {
          org_id: ctx.orgId,
          template_id: tpl.id,
          role_key: roleKey,
          signer_role: s.signer_role,
          role_label: buildGenericReusableRoleLabel(kindIndex, s.signer_role, roleLabelStyle),
          routing_order: s.routing_order,
          delivery_mode: s.delivery_mode,
          require_email_otp: s.signer_role === 'cc' ? false : s.require_email_otp,
          fixed_user_id: null,
          created_at: ctx.now,
          updated_at: ctx.now,
        };
      });

      let insertedRoles: Array<{ id: string }>;
      try {
        insertedRoles = await ctx.trx
          .insertInto('ludy_sign.template_role')
          .values(roleValues)
          .returning(['id'])
          .execute();
      } catch (err) {
        rethrowSignInvalidSigner(err);
      }
      rolesCount = insertedRoles.length;
      envSigners.forEach((s, idx) => {
        const inserted = insertedRoles[idx];
        if (inserted) {
          signerToTemplateRole.set(s.id, {
            id: inserted.id,
            signerRole: s.signer_role,
            routingOrder: s.routing_order,
          });
        }
      });

      // Select ONLY layout/schema columns from ludy_sign.field (never value_text, value_checked, signature_png_base64, or KYC attachments).
      const envFields = await ctx.trx
        .selectFrom('ludy_sign.field')
        .select([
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
          'font_size_pt',
          'options_json',
          'field_key',
          'condition_json',
          'formula_json',
          'validation_json',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', env.id)
        .orderBy('page_number', 'asc')
        .orderBy('id', 'asc')
        .limit(SIGN_MAX_FIELDS)
        .forShare()
        .execute();

      const existingSafeKeys = new Set<string>(
        envFields.flatMap((f) => (f.field_key && !containsPii(f.field_key) ? [f.field_key] : [])),
      );
      const fieldKeyRemap = new Map<string, string>();
      const fieldTypeCounters = new Map<string, number>();
      const allocateNeutralKey = (fieldType: string): string => {
        let counter = (fieldTypeCounters.get(fieldType) ?? 0) + 1;
        while (existingSafeKeys.has(`${fieldType}_${counter}`)) {
          counter += 1;
        }
        fieldTypeCounters.set(fieldType, counter);
        const key = `${fieldType}_${counter}`;
        existingSafeKeys.add(key);
        return key;
      };
      for (const f of envFields) {
        if (f.field_key && containsPii(f.field_key) && !fieldKeyRemap.has(f.field_key)) {
          fieldKeyRemap.set(f.field_key, allocateNeutralKey(f.field_type));
        }
      }
      const remapFieldKey = (key: string | null): string | null =>
        key ? (fieldKeyRemap.get(key) ?? key) : null;

      // Pre-scrub choice options & pricing tables so condition rules referencing a scrubbed option value can be remapped cleanly.
      const optionRemapByKey = new Map<string, Map<string, string>>();
      const scrubbedOptionsByFieldIndex = new Map<number, ReturnType<typeof parseFieldOptions>>();
      envFields.forEach((f, idx) => {
        const parsed = parseFieldOptions(f.options_json);
        if (!parsed) {
          scrubbedOptionsByFieldIndex.set(idx, null);
          return;
        }
        if (Array.isArray(parsed)) {
          const taken = new Set<string>(parsed.filter((opt) => !containsPii(opt)));
          const localMap = new Map<string, string>();
          let optCounter = 1;
          const nextOpts = parsed.map((opt) => {
            if (!containsPii(opt)) return opt;
            const prefix = roleLabelStyle === 'signer_en' ? 'Option' : 'Lựa chọn';
            while (taken.has(`${prefix} ${optCounter}`)) {
              optCounter += 1;
            }
            const neutral = `${prefix} ${optCounter}`;
            optCounter += 1;
            taken.add(neutral);
            localMap.set(opt, neutral);
            return neutral;
          });
          if (localMap.size > 0 && f.field_key) {
            optionRemapByKey.set(f.field_key, localMap);
          }
          scrubbedOptionsByFieldIndex.set(idx, nextOpts);
          return;
        }
        // Pricing table config: neutralize package/addon names matching PII and drop matching descriptions.
        const pkgPrefix = roleLabelStyle === 'signer_en' ? 'Package' : 'Gói';
        const addonPrefix = roleLabelStyle === 'signer_en' ? 'Add-on' : 'Tùy chọn';
        scrubbedOptionsByFieldIndex.set(idx, {
          ...parsed,
          packages: parsed.packages.map((pkg, pIdx) => ({
            ...pkg,
            name: containsPii(pkg.name) ? `${pkgPrefix} ${pIdx + 1}` : pkg.name,
            ...(pkg.description !== undefined
              ? { description: containsPii(pkg.description) ? undefined : pkg.description }
              : {}),
          })),
          addons: parsed.addons.map((addon, aIdx) => ({
            ...addon,
            name: containsPii(addon.name) ? `${addonPrefix} ${aIdx + 1}` : addon.name,
            ...(addon.description !== undefined
              ? { description: containsPii(addon.description) ? undefined : addon.description }
              : {}),
          })),
        });
      });

      const clonedFields = envFields.flatMap((f, idx) => {
        const targetDocIndex =
          f.document_id !== null && envDocIdToDocIndex.size > 0
            ? envDocIdToDocIndex.get(f.document_id)
            : 1;
        if (!targetDocIndex) return [];
        const mappedRole = signerToTemplateRole.get(f.signer_id);
        if (!mappedRole || mappedRole.signerRole === 'cc') return [];
        const effectiveFieldKey = remapFieldKey(f.field_key ?? null);
        const clonedOptions = scrubbedOptionsByFieldIndex.get(idx) ?? null;
        const rawCondition = parseFieldCondition(f.condition_json);
        let clonedCondition: ReturnType<typeof parseFieldCondition> = null;
        if (rawCondition) {
          const keptRules = rawCondition.rules.flatMap((rule) => {
            const remappedKey = fieldKeyRemap.get(rule.fieldKey) ?? rule.fieldKey;
            const optMap = optionRemapByKey.get(rule.fieldKey);
            let nextValue = rule.value;
            if (nextValue !== undefined) {
              if (optMap?.has(nextValue)) {
                nextValue = optMap.get(nextValue)!;
              } else if (
                rule.op !== 'gt' &&
                rule.op !== 'gte' &&
                rule.op !== 'lt' &&
                rule.op !== 'lte' &&
                containsPii(nextValue)
              ) {
                return [];
              }
            }
            return [
              {
                ...rule,
                fieldKey: remappedKey,
                ...(nextValue !== undefined ? { value: nextValue } : {}),
              },
            ];
          });
          clonedCondition = keptRules.length > 0 ? { ...rawCondition, rules: keptRules } : null;
          if (keptRules.length < rawCondition.rules.length) {
            strippedConditionRule = true;
          }
        }
        const rawFormula = parseFieldFormula(f.formula_json);
        const clonedFormula =
          rawFormula && fieldKeyRemap.size > 0
            ? {
                ...rawFormula,
                expression: rawFormula.expression.replace(
                  /\b[a-zA-Z_][a-zA-Z0-9_]*\b/g,
                  (ident) => fieldKeyRemap.get(ident) ?? ident,
                ),
              }
            : rawFormula;
        const clonedValidationRaw = parseFieldValidation(f.validation_json);
        const clonedValidation =
          clonedValidationRaw && clonedValidationRaw.hint
            ? {
                ...clonedValidationRaw,
                ...(sanitizeFieldLabel(clonedValidationRaw.hint)
                  ? { hint: sanitizeFieldLabel(clonedValidationRaw.hint)! }
                  : { hint: undefined }),
              }
            : clonedValidationRaw;
        return [
          {
            row: {
              org_id: ctx.orgId,
              template_id: tpl.id,
              template_role_id: mappedRole.id,
              doc_index: targetDocIndex,
              field_key: effectiveFieldKey,
              field_type: f.field_type,
              page_number: f.page_number,
              x_norm: String(f.x_norm),
              y_norm: String(f.y_norm),
              w_norm: String(f.w_norm),
              h_norm: String(f.h_norm),
              label: sanitizeFieldLabel(f.label),
              required: f.required,
              font_size_pt: f.font_size_pt,
              options_json: serializeFieldOptionsForType(f.field_type, clonedOptions),
              condition_json: serializeFieldCondition(f.field_type, clonedCondition),
              formula_json: serializeFieldFormula(f.field_type, clonedFormula),
              validation_json: serializeFieldValidation(f.field_type, clonedValidation),
              created_at: ctx.now,
              updated_at: ctx.now,
            },
            logicNode: {
              fieldKey: effectiveFieldKey,
              fieldType: f.field_type,
              ownerId: mappedRole.id,
              routingOrder: mappedRole.routingOrder,
              condition: clonedCondition,
              formula: clonedFormula,
            },
          },
        ];
      });

      if (clonedFields.length > 0) {
        const logicCheck = validateSignFieldLogicGraph(
          clonedFields.map((item) => item.logicNode),
          { routingMode },
        );
        if (!logicCheck.ok) {
          throw new DomainError('SIGN_INVALID_FIELD', 422, logicCheck.errors[0] ?? 'Invalid field logic');
        }
        await ctx.trx
          .insertInto('ludy_sign.template_field')
          .values(clonedFields.map((item) => item.row))
          .execute();
        fieldsCount = clonedFields.length;
      }
    }

    if (strippedConditionRule && effectiveStatus !== 'draft') {
      await ctx.trx
        .updateTable('ludy_sign.template')
        .set({ status: 'draft', updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', tpl.id)
        .execute();
      effectiveStatus = 'draft';
    }

    const pendingInserted = insertedDocs.filter((d) => d.inspect_status === 'pending');
    if (pendingInserted.length > 0) {
      if (insertedDocs.length === 1) {
        await ctx.emit('sign.template.inspect_queued', { templateId: tpl.id });
      } else {
        for (const pd of pendingInserted) {
          await ctx.emit('sign.template.document_inspect_queued', {
            templateId: tpl.id,
            documentId: pd.id,
          });
        }
      }
    }

    ctx.audit({
      templateId: tpl.id,
      sourceEnvelopeId: env.id,
      status: effectiveStatus,
      inspectStatus,
      documentCount: insertedDocs.length,
      rolesCount,
      fieldsCount,
      strippedPii: true,
    });

    return {
      templateId: tpl.id,
      title: resolvedTitle,
      status: effectiveStatus,
      inspectStatus,
      version: tpl.version,
      rolesCount,
      fieldsCount,
      documentCount: insertedDocs.length,
      strippedPii: true as const,
    };
  },
});

const zSignTemplateApplyStarterReflowInput = z.strictObject({
  envelopeId: zId,
  fileId: zId,
  pageCount: z.number().int().min(1).max(SIGN_MAX_PAGES),
  preplacedFields: z.array(zSignStarterPreplacedField).min(1).max(24),
});

export const templateApplyStarterReflow = defineCommand({
  name: 'sign.template.apply_starter_reflow',
  input: zSignTemplateApplyStarterReflowInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope', [
      'source_file_id',
      'source_storage_key',
      'source_generation',
      'source_sha256',
      'inspect_status',
      'page_count',
      'page_dimensions_json',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope_document', [
      'file_id',
      'storage_key',
      'generation',
      'source_sha256',
      'inspect_status',
      'page_count',
      'page_dimensions_json',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'field', [
      'page_number',
      'x_norm',
      'y_norm',
      'w_norm',
      'h_norm',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input) => {
    assertSystemCommand(ctx);
    const env = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select(['id', 'status', 'source_kind'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .forUpdate()
      .executeTakeFirst();
    if (!env) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    }
    if (env.source_kind === 'hr_contract' || env.source_kind === 'meeting_minutes') {
      throw new DomainError(
        'SIGN_FORBIDDEN',
        403,
        'Starter dynamic reflow cannot be applied to confidential HR contract or meeting minutes envelopes',
      );
    }
    if (env.status !== 'draft' && env.status !== 'sent') {
      throw new DomainError('SIGN_INVALID_STATE', 409, 'Only draft or sent envelopes can receive starter reflow');
    }

    const signedSigner = await ctx.trx
      .selectFrom('ludy_sign.signer')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .where('status', '=', 'signed')
      .limit(1)
      .executeTakeFirst();
    if (signedSigner) {
      throw new DomainError('SIGN_INVALID_STATE', 409, 'Cannot reflow PDF after a signer has already signed');
    }

    const file = await requireSignSourceFile(ctx, input.fileId);
    await assertNonConfidentialTemplateFile(
      ctx,
      file.id,
      'Confidential HR contract or meeting minutes documents cannot be attached via starter reflow',
    );

    const preplacedByRoleAndType = new Map<string, (typeof input.preplacedFields)[number]>();
    for (const pf of input.preplacedFields) {
      if (pf.pageNumber > input.pageCount) {
        throw new DomainError('SIGN_FIELD_OUT_OF_BOUNDS', 422, 'Preplaced starter field exceeds rendered page count');
      }
      preplacedByRoleAndType.set(`${pf.roleKey}:${pf.fieldType}`, pf);
    }

    const pageDimensionsJson = JSON.stringify(buildA4PageDimensions(input.pageCount));

    await ctx.trx
      .updateTable('ludy_sign.envelope')
      .set({
        source_file_id: file.id,
        source_storage_key: file.storage_key,
        source_generation: file.generation,
        source_sha256: file.sha256,
        inspect_status: 'passed',
        page_count: input.pageCount,
        page_dimensions_json: pageDimensionsJson,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', env.id)
      .execute();

    await ctx.trx
      .updateTable('ludy_sign.envelope_document')
      .set({
        file_id: file.id,
        storage_key: file.storage_key,
        generation: file.generation,
        source_sha256: file.sha256,
        inspect_status: 'passed',
        page_count: input.pageCount,
        page_dimensions_json: pageDimensionsJson,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .where('doc_index', '=', 1)
      .execute();

    const signers = await ctx.trx
      .selectFrom('ludy_sign.signer')
      .select(['id', 'role_key'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .execute();
    const roleKeyBySignerId = new Map(signers.map((s) => [s.id, s.role_key]));

    const envFields = await ctx.trx
      .selectFrom('ludy_sign.field')
      .select(['id', 'signer_id', 'field_type'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .execute();

    let updatedFieldsCount = 0;
    for (const f of envFields) {
      const roleKey = roleKeyBySignerId.get(f.signer_id);
      if (!roleKey) continue;
      const match = preplacedByRoleAndType.get(`${roleKey}:${f.field_type}`);
      if (!match) continue;
      await ctx.trx
        .updateTable('ludy_sign.field')
        .set({
          page_number: match.pageNumber,
          x_norm: formatSignMicroNorm(toSignMicroNorm(match.xNorm)),
          y_norm: formatSignMicroNorm(toSignMicroNorm(match.yNorm)),
          w_norm: formatSignMicroNorm(toSignMicroNorm(match.wNorm)),
          h_norm: formatSignMicroNorm(toSignMicroNorm(match.hNorm)),
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', f.id)
        .execute();
      updatedFieldsCount += 1;
    }

    ctx.audit({
      envelopeId: env.id,
      fileId: file.id,
      pageCount: input.pageCount,
      updatedFieldsCount,
    });

    return {
      envelopeId: env.id,
      fileId: file.id,
      pageCount: input.pageCount,
      updatedFieldsCount,
    };
  },
});

export const signTemplateCommands: SignCommandList = [
  templateCreate,
  templateCreateFromEnvelope,
  templateInstallStarter,
  templateInspectComplete,
  templateUpdate,
  templateSharedSummarySet,
  templateRolesSet,
  templateFieldsSet,
  templateDocumentAdd,
  templateDocumentRemove,
  templateDocumentReorder,
  templateArchive,
  templateDirectLinkSet,
  templateDirectLinkRotate,
  templateInstantiate,
  templateApplyStarterReflow,
  docxMergeComplete,
];

export const signTemplateQueries: SignQueryList = [
  templateList,
  templateListStarters,
  templateGet,
  templateInspectJobData,
  docxMergePayload,
];
