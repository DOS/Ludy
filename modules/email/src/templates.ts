// SPDX-License-Identifier: AGPL-3.0-only
// Block templates, immutable published versions, built-in slot resolution, and preview rendering (#541, email plan 3.5).
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  EMAIL_TEMPLATE_LOCALES,
  EMAIL_TEMPLATE_SLOTS,
  tableWrite,
  zEmailBlocks,
  zEmailPreviewTicketInput,
  zEmailStarterTemplateListInput,
  zEmailTemplateCreateCall,
  zEmailTemplateGetInput,
  zEmailTemplateRefCall,
  zEmailTemplateUpdateCall,
  zId,
  type EmailBlock,
  type EmailStarterTemplateList,
  type EmailTemplateDetail,
  type EmailTemplateKind,
  type EmailTemplateList,
  type EmailTemplateLocale,
  type EmailTemplatePublishResult,
  type EmailTemplateSlot,
  type EmailTemplateSummary,
  type EmailTemplateVersion,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext } from '@ludy/kernel-runtime';
import {
  allBuiltinTemplates,
  allStarterTemplates,
  allowedFieldsFor,
  builtinTemplateFor,
  defaultQcLabelForPack,
  hashTemplateContent,
  lintEmailTemplate,
  renderEmailTemplate,
  resolveCampaignUtmParams,
  resolveEmailDefaultPublicUrl,
  sampleMergeFields,
} from './domain/index.ts';
import { emailManifest } from './manifest.ts';
import { readOrgEmailLocale } from './org-locale.ts';
import { deploymentPublicUrl } from './settings.ts';

const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const MEMBERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const MAX_ACTIVE_TEMPLATES_PER_ORG = 100;
const MAX_TOTAL_TEMPLATES_PER_ORG = 500;

const templateNotFound = () => new DomainError('EMAIL_TEMPLATE_NOT_FOUND', 404, 'Không tìm thấy mẫu email này');

interface TemplateRow {
  id: string;
  kind: EmailTemplateKind;
  slot: EmailTemplateSlot | null;
  api_slug: string | null;
  locale: EmailTemplateLocale;
  name: string;
  subject: string;
  preheader: string;
  blocks: unknown;
  published_version: number | null;
  archived_at: Date | null;
  ai_drafted: boolean;
  created_at: Date;
  updated_at: Date;
}

interface TemplateVersionRow {
  id: string;
  template_id: string;
  version: number;
  subject: string;
  preheader: string;
  blocks: unknown;
  text_body: string;
  content_sha256: string;
  published_by: string;
  published_at: Date;
}

const TEMPLATE_COLS = [
  'id',
  'kind',
  'slot',
  'api_slug',
  'locale',
  'name',
  'subject',
  'preheader',
  'blocks',
  'published_version',
  'archived_at',
  'ai_drafted',
  'created_at',
  'updated_at',
] as const;

const VERSION_COLS = [
  'id',
  'template_id',
  'version',
  'subject',
  'preheader',
  'blocks',
  'text_body',
  'content_sha256',
  'published_by',
  'published_at',
] as const;

function parseBlocks(raw: unknown): EmailBlock[] {
  return zEmailBlocks.parse(raw);
}

function templateSummaryView(row: TemplateRow): EmailTemplateSummary {
  const blocks = parseBlocks(row.blocks);
  return {
    id: row.id,
    kind: row.kind,
    slot: row.slot,
    apiSlug: row.api_slug,
    locale: row.locale,
    name: row.name,
    subject: row.subject,
    preheader: row.preheader,
    blocks,
    publishedVersion: row.published_version,
    archivedAt: row.archived_at ? row.archived_at.toISOString() : null,
    aiDrafted: row.ai_drafted,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    lintIssues: lintEmailTemplate({
      kind: row.kind,
      slot: row.slot,
      subject: row.subject,
      preheader: row.preheader,
      blocks,
    }),
  };
}

function templateVersionView(row: TemplateVersionRow): EmailTemplateVersion {
  return {
    id: row.id,
    templateId: row.template_id,
    version: row.version,
    subject: row.subject,
    preheader: row.preheader,
    blocks: parseBlocks(row.blocks),
    textBody: row.text_body,
    contentSha256: row.content_sha256,
    publishedBy: row.published_by,
    publishedAt: row.published_at.toISOString(),
  };
}

function assertSaveConstraints(input: {
  kind: EmailTemplateKind;
  slot: EmailTemplateSlot | null;
  subject: string;
  preheader: string;
  blocks: readonly EmailBlock[];
}): void {
  const issues = lintEmailTemplate(input);
  const blocking = issues.filter(
    (issue) =>
      (issue.code === 'PROMOTIONAL_IN_TRANSACTIONAL' && issue.severity === 'error') ||
      issue.code === 'UNSAFE_URL',
  );
  if (blocking.length > 0) {
    const first = blocking[0]!;
    throw new DomainError(first.code, 422, first.detail, { issues: blocking });
  }
}

// The one place a template is made, for a person's `email.template.create` and for an AI app's `email.mcp.template_draft_save` (#6441): the same kind and slot rules, lint, limits and unpublished start, with the
// AI mark (`aiDrafted`) set by the caller and never by the input. A template starts unpublished either way: publishing is a person's own command.
export async function insertTemplateDraftRow(
  ctx: CommandContext,
  input: { kind: EmailTemplateKind; slot?: EmailTemplateSlot | null | undefined; apiSlug?: string | null | undefined; locale: EmailTemplateLocale; name: string; subject: string; preheader: string; blocks: readonly EmailBlock[] },
  aiDrafted: boolean,
): Promise<EmailTemplateSummary> {
  if (ctx.actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên đang đăng nhập mới tạo được mẫu email');
  }
  const slot = input.kind === 'transactional' ? (input.slot ?? null) : null;
  const apiSlug = input.kind === 'transactional' ? (input.apiSlug ?? null) : null;
  if (input.kind === 'transactional' && slot && apiSlug) {
    throw new DomainError('TEMPLATE_SLOT_API_SLUG_CONFLICT', 422, 'Transactional templates cannot set both a built-in slot and an API slug');
  }
  if (input.kind === 'transactional' && !slot && !apiSlug) {
    throw new DomainError('TEMPLATE_SLOT_REQUIRED', 422, 'Mẫu giao dịch phải gắn với một vị trí thư cụ thể hoặc mã API (apiSlug)');
  }
  if (input.kind === 'campaign' && (input.slot || input.apiSlug)) {
    throw new DomainError('TEMPLATE_SLOT_FORBIDDEN', 422, 'Mẫu chiến dịch tiếp thị không gắn vào vị trí giao dịch hoặc mã API');
  }
  assertSaveConstraints({
    kind: input.kind,
    slot,
    subject: input.subject,
    preheader: input.preheader,
    blocks: input.blocks,
  });

  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_email.template:${ctx.orgId}`}, 0))`.execute(ctx.trx);
  const existing = await ctx.trx
    .selectFrom('ludy_email.template')
    .select(['id', 'archived_at'])
    .where('org_id', '=', ctx.orgId)
    .execute();
  const activeCount = existing.filter((row) => row.archived_at === null).length;
  if (activeCount >= MAX_ACTIVE_TEMPLATES_PER_ORG) {
    throw new DomainError('TEMPLATE_LIMIT', 409, `Mỗi tổ chức có tối đa ${MAX_ACTIVE_TEMPLATES_PER_ORG} mẫu email đang hoạt động`);
  }
  if (existing.length >= MAX_TOTAL_TEMPLATES_PER_ORG) {
    throw new DomainError('TEMPLATE_LIMIT', 409, `Mỗi tổ chức có tối đa ${MAX_TOTAL_TEMPLATES_PER_ORG} mẫu email kể cả mẫu lưu trữ`);
  }

  let inserted: TemplateRow;
  try {
    inserted = (await ctx.trx
      .insertInto('ludy_email.template')
      .values({
        org_id: ctx.orgId,
        kind: input.kind,
        slot,
        api_slug: apiSlug,
        locale: input.locale,
        name: input.name,
        subject: input.subject,
        preheader: input.preheader,
        blocks: JSON.stringify(input.blocks),
        created_by: ctx.actor.userId,
        ai_drafted: aiDrafted,
      })
      .returning(TEMPLATE_COLS)
      .executeTakeFirstOrThrow()) as TemplateRow;
  } catch (error) {
    const code = (error as { code?: string }).code;
    const constraint = (error as { constraint?: string }).constraint;
    const msg = error instanceof Error ? error.message : String(error);
    if (code === '23505') {
      if (constraint === 'template_active_api_slug_uq' || msg.includes('template_active_api_slug_uq')) {
        throw new DomainError('TEMPLATE_API_SLUG_EXISTS', 409, 'An active transactional template with this API slug already exists');
      }
      throw new DomainError('TEMPLATE_SLOT_EXISTS', 409, 'Đã có một mẫu đang hoạt động cho vị trí và ngôn ngữ này');
    }
    throw error;
  }

  ctx.audit({ templateId: inserted.id, kind: inserted.kind, slot: inserted.slot, apiSlug: inserted.api_slug, locale: inserted.locale, ...(aiDrafted ? { aiDrafted: true } : {}) });
  return templateSummaryView(inserted);
}

export const emailTemplateCreate = defineCommand({
  name: 'email.template.create',
  input: zEmailTemplateCreateCall.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'template', [
      'kind',
      'slot',
      'api_slug',
      'locale',
      'name',
      'subject',
      'preheader',
      'blocks',
      'ai_drafted',
      'created_by',
    ]),
  ],
  handler: (ctx, input): Promise<EmailTemplateSummary> => insertTemplateDraftRow(ctx, input, false),
});

export const emailTemplateUpdate = defineCommand({
  name: 'email.template.update',
  input: zEmailTemplateUpdateCall.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [tableWrite(emailManifest.tables, 'ludy_email', 'template', ['api_slug', 'name', 'subject', 'preheader', 'blocks', 'updated_at'])],
  handler: async (ctx, input): Promise<EmailTemplateSummary> => {
    const existing = (await ctx.trx
      .selectFrom('ludy_email.template')
      .select(TEMPLATE_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst()) as TemplateRow | undefined;
    if (!existing) throw templateNotFound();
    if (existing.archived_at !== null) {
      throw new DomainError('TEMPLATE_ARCHIVED', 409, 'Mẫu email đã được lưu trữ, không thể chỉnh sửa');
    }

    let nextApiSlug = existing.api_slug;
    if (input.apiSlug !== undefined) {
      if (existing.kind !== 'transactional' || existing.slot !== null) {
        if (input.apiSlug !== null) {
          throw new DomainError('TEMPLATE_API_SLUG_FORBIDDEN', 422, 'Only custom transactional templates can set an API slug');
        }
      } else {
        if (input.apiSlug === null) {
          throw new DomainError('TEMPLATE_API_SLUG_REQUIRED', 422, 'Custom transactional templates require an API slug');
        }
        nextApiSlug = input.apiSlug;
      }
    }

    assertSaveConstraints({
      kind: existing.kind,
      slot: existing.slot,
      subject: input.subject,
      preheader: input.preheader,
      blocks: input.blocks,
    });

    let updated: TemplateRow;
    try {
      updated = (await ctx.trx
        .updateTable('ludy_email.template')
        .set({
          api_slug: nextApiSlug,
          name: input.name,
          subject: input.subject,
          preheader: input.preheader,
          blocks: JSON.stringify(input.blocks),
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.id)
        .returning(TEMPLATE_COLS)
        .executeTakeFirstOrThrow()) as TemplateRow;
    } catch (error) {
      const code = (error as { code?: string }).code;
      const constraint = (error as { constraint?: string }).constraint;
      const msg = error instanceof Error ? error.message : String(error);
      if (code === '23505' && (constraint === 'template_active_api_slug_uq' || msg.includes('template_active_api_slug_uq'))) {
        throw new DomainError('TEMPLATE_API_SLUG_EXISTS', 409, 'An active transactional template with this API slug already exists');
      }
      throw error;
    }

    ctx.audit({ templateId: updated.id, ...(updated.api_slug !== existing.api_slug ? { apiSlug: updated.api_slug } : {}) });
    return templateSummaryView(updated);
  },
});

const CUSTOM_API_MERGE_TOKEN_RE = /\{\{([a-zA-Z0-9_]{1,40})\}\}/g;

function withCustomApiTemplateSampleFields(
  baseFields: Record<string, string>,
  subject: string,
  preheader: string,
  blocks: readonly EmailBlock[],
): Record<string, string> {
  const fields: Record<string, string> = { ...baseFields };
  const fillFromText = (raw: string | undefined, isUrl = false): void => {
    if (!raw) return;
    CUSTOM_API_MERGE_TOKEN_RE.lastIndex = 0;
    for (let match = CUSTOM_API_MERGE_TOKEN_RE.exec(raw); match !== null; match = CUSTOM_API_MERGE_TOKEN_RE.exec(raw)) {
      const key = match[1]!;
      if (fields[key] === undefined) {
        fields[key] = isUrl || key.toLowerCase().endsWith('url') ? 'https://example.com' : `[${key}]`;
      }
    }
  };
  fillFromText(subject);
  fillFromText(preheader);
  for (const block of blocks) {
    switch (block.type) {
      case 'heading':
      case 'text':
      case 'footer':
        fillFromText(block.text);
        break;
      case 'button':
        fillFromText(block.label);
        fillFromText(block.url, true);
        break;
      case 'image':
        fillFromText(block.url, true);
        fillFromText(block.alt);
        break;
      case 'columns':
        for (const col of block.columns) {
          fillFromText(col.heading);
          fillFromText(col.text);
        }
        break;
      case 'promo':
        fillFromText(block.badge);
        fillFromText(block.title);
        fillFromText(block.body);
        fillFromText(block.buttonLabel);
        fillFromText(block.buttonUrl, true);
        break;
      case 'divider':
        break;
    }
  }
  return fields;
}

export const emailTemplatePublish = defineCommand({
  name: 'email.template.publish',
  input: zEmailTemplateRefCall.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'template_version', [
      'template_id',
      'version',
      'subject',
      'preheader',
      'blocks',
      'text_body',
      'content_sha256',
      'published_by',
    ]),
    tableWrite(emailManifest.tables, 'ludy_email', 'template', ['published_version', 'updated_at']),
  ],
  handler: async (ctx, input): Promise<EmailTemplatePublishResult> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên đang đăng nhập mới xuất bản được mẫu email');
    }
    const row = (await ctx.trx
      .selectFrom('ludy_email.template')
      .select(TEMPLATE_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst()) as TemplateRow | undefined;
    if (!row) throw templateNotFound();
    if (row.archived_at !== null) {
      throw new DomainError('TEMPLATE_ARCHIVED', 409, 'Mẫu email đã được lưu trữ, không thể xuất bản');
    }

    const blocks = parseBlocks(row.blocks);
    const issues = lintEmailTemplate({
      kind: row.kind,
      slot: row.slot,
      subject: row.subject,
      preheader: row.preheader,
      blocks,
    });
    const blockingErrors = issues.filter((issue) => issue.severity === 'error');
    if (blockingErrors.length > 0) {
      throw new DomainError('TEMPLATE_LINT_FAILED', 422, blockingErrors[0]!.detail, { issues: blockingErrors });
    }

    const orgLocale = await readOrgEmailLocale(ctx);
    // Publish persists a deterministic archival plain-text snapshot using org-pack/deployment URL defaults; runtime senders
    // resolve blocks via email.template.resolve and re-render with live org, deployment BRAND_NAME/PUBLIC_URL, and recipient fields.
    const defaultPublicUrl = resolveEmailDefaultPublicUrl({
      configuredPublicUrl: deploymentPublicUrl(),
      localizationPack: orgLocale.localizationPack,
    });
    const basePreviewFields = sampleMergeFields(orgLocale.name ?? 'Ludy', 'Ludy', defaultPublicUrl, {
      locale: row.locale,
      localizationPack: orgLocale.localizationPack,
    });
    const previewFields =
      row.kind === 'transactional' && row.slot === null
        ? withCustomApiTemplateSampleFields(basePreviewFields, row.subject, row.preheader, blocks)
        : basePreviewFields;
    const rendered = renderEmailTemplate(
      {
        kind: row.kind,
        locale: row.locale,
        subject: row.subject,
        preheader: row.preheader,
        blocks,
      },
      previewFields,
      undefined,
      {
        localizationPack: orgLocale.localizationPack,
        countryCode: orgLocale.countryCode,
        publicUrl: defaultPublicUrl,
      },
    );
    const textBody = rendered.text.trim().length > 0 ? rendered.text : row.subject.trim();
    const contentSha256 = hashTemplateContent({
      subject: row.subject,
      preheader: row.preheader,
      blocks,
      textBody,
    });

    const nextVersion = (row.published_version ?? 0) + 1;
    const versionRow = (await ctx.trx
      .insertInto('ludy_email.template_version')
      .values({
        org_id: ctx.orgId,
        template_id: row.id,
        version: nextVersion,
        subject: row.subject,
        preheader: row.preheader,
        blocks: JSON.stringify(blocks),
        text_body: textBody,
        content_sha256: contentSha256,
        published_by: ctx.actor.userId,
      })
      .returning(VERSION_COLS)
      .executeTakeFirstOrThrow()) as TemplateVersionRow;

    const updatedTemplate = (await ctx.trx
      .updateTable('ludy_email.template')
      .set({ published_version: nextVersion, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .returning(TEMPLATE_COLS)
      .executeTakeFirstOrThrow()) as TemplateRow;

    ctx.audit({ templateId: row.id, version: nextVersion });
    return {
      template: templateSummaryView(updatedTemplate),
      version: templateVersionView(versionRow),
    };
  },
});

export const emailTemplateArchive = defineCommand({
  name: 'email.template.archive',
  input: zEmailTemplateRefCall.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [tableWrite(emailManifest.tables, 'ludy_email', 'template', ['archived_at', 'updated_at'])],
  handler: async (ctx, input): Promise<EmailTemplateSummary> => {
    const row = (await ctx.trx
      .selectFrom('ludy_email.template')
      .select(TEMPLATE_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst()) as TemplateRow | undefined;
    if (!row) throw templateNotFound();
    if (row.archived_at !== null) return templateSummaryView(row);

    const updated = (await ctx.trx
      .updateTable('ludy_email.template')
      .set({ archived_at: ctx.now, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .returning(TEMPLATE_COLS)
      .executeTakeFirstOrThrow()) as TemplateRow;

    ctx.audit({ templateId: updated.id, slot: updated.slot });
    return templateSummaryView(updated);
  },
});

export const emailTemplateDelete = defineCommand({
  name: 'email.template.delete',
  input: zEmailTemplateRefCall.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [tableWrite(emailManifest.tables, 'ludy_email', 'template', ['name'])],
  handler: async (ctx, input): Promise<{ deleted: true }> => {
    const row = await ctx.trx
      .selectFrom('ludy_email.template')
      .select(['id', 'name', 'published_version'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw templateNotFound();
    if (row.published_version !== null) {
      throw new DomainError('TEMPLATE_PUBLISHED_DELETE_FORBIDDEN', 409, 'Mẫu đã xuất bản chỉ có thể lưu trữ, không thể xóa');
    }

    await ctx.trx
      .deleteFrom('ludy_email.template')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .execute();

    ctx.audit({ templateId: row.id });
    return { deleted: true };
  },
});

export const emailTemplateList = defineQuery({
  name: 'email.template.list',
  input: z.strictObject({}),
  access: MANAGERS,
  handler: async (ctx): Promise<EmailTemplateList> => {
    const rows = (await ctx.trx
      .selectFrom('ludy_email.template')
      .select(TEMPLATE_COLS)
      .where('org_id', '=', ctx.orgId)
      .orderBy(sql`archived_at IS NOT NULL`, 'asc')
      .orderBy('updated_at', 'desc')
      .limit(MAX_TOTAL_TEMPLATES_PER_ORG)
      .execute()) as TemplateRow[];

    const activePublished = new Set(
      rows
        .filter((r) => r.kind === 'transactional' && r.slot && r.archived_at === null && r.published_version !== null)
        .map((r) => `${r.slot}:${r.locale}`),
    );

    const builtins = allBuiltinTemplates().map((b) => ({
      ...b,
      allowedFields: [...allowedFieldsFor('transactional', b.slot)],
      overridden: activePublished.has(`${b.slot}:${b.locale}`),
    }));

    return {
      templates: rows.map(templateSummaryView),
      builtins,
    };
  },
});

export const emailTemplateStarters = defineQuery({
  name: 'email.template.starters',
  input: zEmailStarterTemplateListInput,
  access: MEMBERS,
  handler: async (ctx, input): Promise<EmailStarterTemplateList> => {
    const orgLocale = await readOrgEmailLocale(ctx);
    const settingRow = await ctx.trx
      .selectFrom('ludy_email.marketing_setting')
      .select('qc_label_enabled')
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    const qcLabelEnabled = settingRow ? settingRow.qc_label_enabled : defaultQcLabelForPack(orgLocale.localizationPack);
    const publicUrl = resolveEmailDefaultPublicUrl({
      configuredPublicUrl: deploymentPublicUrl(),
      localizationPack: orgLocale.localizationPack,
    });
    return {
      starters: allStarterTemplates({
        ...input,
        localizationPack: orgLocale.localizationPack,
        publicUrl,
        qcLabelEnabled,
      }),
    };
  },
});

export const emailTemplateGet = defineQuery({
  name: 'email.template.get',
  input: zEmailTemplateGetInput,
  access: MANAGERS,
  handler: async (ctx, input): Promise<EmailTemplateDetail> => {
    const row = (await ctx.trx
      .selectFrom('ludy_email.template')
      .select(TEMPLATE_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .executeTakeFirst()) as TemplateRow | undefined;
    if (!row) throw templateNotFound();

    const versions = (await ctx.trx
      .selectFrom('ludy_email.template_version')
      .select(VERSION_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('template_id', '=', row.id)
      .orderBy('version', 'desc')
      .limit(50)
      .execute()) as TemplateVersionRow[];

    return {
      template: templateSummaryView(row),
      versions: versions.map(templateVersionView),
      allowedFields: [...allowedFieldsFor(row.kind, row.slot)],
    };
  },
});

export const emailTemplateResolve = defineQuery({
  name: 'email.template.resolve',
  input: z.strictObject({
    slot: z.enum(EMAIL_TEMPLATE_SLOTS),
    locale: z.enum(EMAIL_TEMPLATE_LOCALES).default('vi'),
  }),
  access: MEMBERS,
  handler: async (ctx, input) => {
    const row = (await ctx.trx
      .selectFrom('ludy_email.template as t')
      .innerJoin('ludy_email.template_version as v', (join) =>
        join.onRef('v.org_id', '=', 't.org_id').onRef('v.template_id', '=', 't.id').onRef('v.version', '=', 't.published_version'),
      )
      .select(['t.id as template_id', 't.locale', 'v.version', 'v.subject', 'v.preheader', 'v.blocks'])
      .where('t.org_id', '=', ctx.orgId)
      .where('t.kind', '=', 'transactional')
      .where('t.slot', '=', input.slot)
      .where('t.locale', '=', input.locale)
      .where('t.archived_at', 'is', null)
      .executeTakeFirst()) as
      | { template_id: string; locale: EmailTemplateLocale; version: number; subject: string; preheader: string; blocks: unknown }
      | undefined;

    if (row) {
      return {
        source: 'override' as const,
        templateId: row.template_id,
        version: row.version,
        kind: 'transactional' as const,
        locale: row.locale,
        subject: row.subject,
        preheader: row.preheader,
        blocks: parseBlocks(row.blocks),
      };
    }

    const builtin = builtinTemplateFor(input.slot, input.locale);
    return {
      source: 'builtin' as const,
      templateId: null,
      version: 1,
      kind: 'transactional' as const,
      locale: builtin.locale,
      subject: builtin.subject,
      preheader: builtin.preheader,
      blocks: builtin.blocks,
    };
  },
});

export const emailTemplatePreviewHtml = defineQuery({
  name: 'email.template.preview_html',
  input: z.strictObject({
    target: zEmailPreviewTicketInput,
    brandName: z.string().trim().min(1).max(120).default('Ludy'),
    publicUrl: z.string().trim().min(1).max(340).optional(),
  }),
  access: MEMBERS,
  handler: async (ctx, input): Promise<{ subject: string; html: string; text: string; blockRemoteImages?: boolean }> => {
    if (input.target.source !== 'campaign' && ctx.actor.type !== 'system' && ctx.role !== 'owner' && ctx.role !== 'admin') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới xem trước mẫu email');
    }
    const orgLocale = await readOrgEmailLocale(ctx);
    const resolvedPublicUrl = resolveEmailDefaultPublicUrl({
      explicitPublicUrl: input.publicUrl,
      configuredPublicUrl: deploymentPublicUrl(),
      localizationPack: orgLocale.localizationPack,
    });

    if (input.target.source === 'builtin') {
      const spec = builtinTemplateFor(input.target.slot, input.target.locale);
      const fields = sampleMergeFields(orgLocale.name ?? input.brandName, input.brandName, resolvedPublicUrl, {
        locale: input.target.locale,
        localizationPack: orgLocale.localizationPack,
      });
      const rendered = renderEmailTemplate({ kind: 'transactional', ...spec }, fields);
      return { subject: rendered.subject, html: rendered.html, text: rendered.text };
    }

    if (input.target.source === 'campaign') {
      const campaign = await ctx.trx
        .selectFrom('ludy_email.campaign as c')
        .innerJoin('ludy_email.topic as tp', (j) => j.onRef('tp.org_id', '=', 'c.org_id').onRef('tp.id', '=', 'c.topic_id'))
        .select([
          'c.name',
          'c.locale',
          'c.subject',
          'c.preheader',
          'c.blocks',
          'c.ai_drafted',
          'c.ab_enabled',
          'c.utm_enabled',
          'c.utm_source',
          'c.utm_medium',
          'c.utm_campaign',
          'c.utm_content',
          'tp.name as topic_name',
        ])
        .where('c.org_id', '=', ctx.orgId)
        .where('c.id', '=', input.target.campaignId)
        .executeTakeFirst();
      if (!campaign) throw new DomainError('CAMPAIGN_NOT_FOUND', 404, 'Không tìm thấy chiến dịch email này');
      const fields = sampleMergeFields(orgLocale.name ?? input.brandName, input.brandName, resolvedPublicUrl, {
        locale: campaign.locale,
        localizationPack: orgLocale.localizationPack,
      });
      const utmParams = resolveCampaignUtmParams(
        {
          name: campaign.name,
          abEnabled: campaign.ab_enabled,
          utmEnabled: campaign.utm_enabled,
          utmSource: campaign.utm_source,
          utmMedium: campaign.utm_medium,
          utmCampaign: campaign.utm_campaign,
          utmContent: campaign.utm_content,
        },
        campaign.ab_enabled ? 'A' : '',
      );
      const rendered = renderEmailTemplate(
        {
          kind: 'campaign',
          locale: campaign.locale,
          subject: campaign.subject,
          preheader: campaign.preheader,
          blocks: parseBlocks(campaign.blocks),
        },
        { ...fields, topic_name: campaign.topic_name },
        undefined,
        {
          utm: utmParams,
          localizationPack: orgLocale.localizationPack,
          countryCode: orgLocale.countryCode,
          legalAddress: orgLocale.address,
          publicUrl: resolvedPublicUrl,
        },
      );
      // A draft an AI app wrote loads no remote image in the preview (the page's CSP follows this flag).
      return { subject: rendered.subject, html: rendered.html, text: rendered.text, ...(campaign.ai_drafted ? { blockRemoteImages: true } : {}) };
    }

    const template = (await ctx.trx
      .selectFrom('ludy_email.template')
      .select(['id', 'kind', 'locale', 'subject', 'preheader', 'blocks', 'ai_drafted'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.target.templateId)
      .where('archived_at', 'is', null)
      .executeTakeFirst()) as Pick<TemplateRow, 'id' | 'kind' | 'locale' | 'subject' | 'preheader' | 'blocks' | 'ai_drafted'> | undefined;
    if (!template) throw templateNotFound();

    let subject = template.subject;
    let preheader = template.preheader;
    let blocks = parseBlocks(template.blocks);

    if (input.target.version !== undefined) {
      const versionRow = await ctx.trx
        .selectFrom('ludy_email.template_version')
        .select(['subject', 'preheader', 'blocks'])
        .where('org_id', '=', ctx.orgId)
        .where('template_id', '=', template.id)
        .where('version', '=', input.target.version)
        .executeTakeFirst();
      if (!versionRow) throw new DomainError('TEMPLATE_VERSION_NOT_FOUND', 404, 'Không tìm thấy phiên bản mẫu email này');
      subject = versionRow.subject;
      preheader = versionRow.preheader;
      blocks = parseBlocks(versionRow.blocks);
    }

    const fields = sampleMergeFields(orgLocale.name ?? input.brandName, input.brandName, resolvedPublicUrl, {
      locale: template.locale,
      localizationPack: orgLocale.localizationPack,
    });
    const rendered = renderEmailTemplate(
      {
        kind: template.kind,
        locale: template.locale,
        subject,
        preheader,
        blocks,
      },
      fields,
      undefined,
      {
        localizationPack: orgLocale.localizationPack,
        countryCode: orgLocale.countryCode,
        legalAddress: orgLocale.address,
        publicUrl: resolvedPublicUrl,
      },
    );
    // A template an AI app wrote loads no remote image in the preview either (the page's CSP follows this flag).
    return { subject: rendered.subject, html: rendered.html, text: rendered.text, ...(template.ai_drafted ? { blockRemoteImages: true } : {}) };
  },
});

// Keep zId import referenced cleanly when schemas grow.
export const zTemplateIdRef = zId;

export const templateCommands = [
  emailTemplateCreate,
  emailTemplateUpdate,
  emailTemplatePublish,
  emailTemplateArchive,
  emailTemplateDelete,
];

export const templateQueries = [
  emailTemplateList,
  emailTemplateStarters,
  emailTemplateGet,
  emailTemplateResolve,
  emailTemplatePreviewHtml,
];
