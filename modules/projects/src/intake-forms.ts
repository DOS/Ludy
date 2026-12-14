// SPDX-License-Identifier: AGPL-3.0-only
// Per-project shareable public intake forms -> Triage (#8342, Wave 17F Slice 1, ADR-0062, ADR-0058).
// Every state change runs through Runtime.execute() in ludy_tenant context so #285 agent_write_guard
// and #2604 project_visibility hold on every read and write.
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import {
  PROJECT_INTAKE_CUSTOM_QUESTIONS_MAX,
  PROJECT_INTAKE_FORMS_MAX,
  PROJECT_INTAKE_PAGE_PREFIX,
  tableWrite,
  zProjectIntakeAllowedFields,
  zProjectIntakeCustomQuestion,
  zProjectIntakeFormCreateInput,
  zProjectIntakeFormListInput,
  zProjectIntakeFormRevokeInput,
  zProjectIntakeFormUpdateInput,
  type ProjectIntakeAllowedFields,
  type ProjectIntakeCustomQuestion,
  type ProjectIntakeFormCreateResult,
  type ProjectIntakeFormItem,
  type ProjectIntakeFormListResult,
  type ProjectIntakeFormMutateResult,
  type ProjectIntakeFormUpdateResult,
  type ProjectPortalLinkState,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, sha256Hex } from '@ludy/kernel-runtime';
import { projectsManifest } from './manifest.ts';
import {
  READERS,
  WRITERS,
  assertNotArchived,
  canManageProject,
  canWriteProject,
  loadProject,
  memberProfilesMap,
  userOf,
  type Trx,
} from './shared.ts';

const TABLES = projectsManifest.tables;

const intakeFormNotFound = () =>
  new DomainError('PROJECT_INTAKE_FORM_NOT_FOUND', 404, 'Không tìm thấy biểu mẫu tiếp nhận yêu cầu này');

interface IntakeFormRow {
  id: string;
  project_id: string;
  title: string;
  description: string | null;
  allowed_fields: unknown;
  custom_questions: unknown;
  expires_at: Date | string | null;
  revoked_at: Date | string | null;
  created_by: string;
  created_at: Date | string;
  updated_at: Date | string;
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function formState(revokedAt: Date | string | null, expiresAt: Date | string | null, now: Date): ProjectPortalLinkState {
  if (revokedAt !== null) return 'revoked';
  if (expiresAt !== null && new Date(expiresAt).getTime() <= now.getTime()) return 'expired';
  return 'live';
}

function parseAllowedFields(raw: unknown): ProjectIntakeAllowedFields {
  const parsed = zProjectIntakeAllowedFields.safeParse(raw ?? {});
  if (parsed.success) return parsed.data;
  return {
    description: true,
    priority: true,
    submitterName: true,
    submitterContact: true,
  };
}

const zStoredCustomQuestions = z
  .array(zProjectIntakeCustomQuestion)
  .max(PROJECT_INTAKE_CUSTOM_QUESTIONS_MAX);

function parseCustomQuestions(raw: unknown): ProjectIntakeCustomQuestion[] {
  const parsed = zStoredCustomQuestions.safeParse(raw ?? []);
  return parsed.success ? parsed.data : [];
}

function normalizeCustomQuestions(
  questions: readonly ProjectIntakeCustomQuestion[] | undefined,
): ProjectIntakeCustomQuestion[] {
  if (!questions || questions.length === 0) return [];
  return questions.map((q) => ({
    key: q.key.trim(),
    label: q.label.trim(),
    type: q.type,
    required: Boolean(q.required),
    ...(q.type === 'select' && q.options ? { options: q.options.map((opt) => opt.trim()) } : {}),
    ...(q.placeholder !== undefined && q.placeholder.trim().length > 0 ? { placeholder: q.placeholder.trim() } : {}),
  }));
}

function toIntakeFormItem(
  row: IntakeFormRow,
  now: Date,
  canManage: boolean,
  creatorName: string | null,
): ProjectIntakeFormItem {
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    description: row.description,
    allowedFields: parseAllowedFields(row.allowed_fields),
    customQuestions: parseCustomQuestions(row.custom_questions),
    state: formState(row.revoked_at, row.expires_at, now),
    expiresAt: row.expires_at ? toIso(row.expires_at) : null,
    revokedAt: row.revoked_at ? toIso(row.revoked_at) : null,
    createdBy: row.created_by,
    createdByName: creatorName,
    canManage,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

async function loadIntakeForm(trx: Trx, orgId: string, intakeFormId: string, lock = false): Promise<IntakeFormRow> {
  let q = trx
    .selectFrom('ludy_projects.project_intake_form')
    .select([
      'id',
      'project_id',
      'title',
      'description',
      'allowed_fields',
      'custom_questions',
      'expires_at',
      'revoked_at',
      'created_by',
      'created_at',
      'updated_at',
    ])
    .where('org_id', '=', orgId)
    .where('id', '=', intakeFormId);
  if (lock) q = q.forUpdate();
  const row = await q.executeTakeFirst();
  if (!row) throw intakeFormNotFound();
  return row;
}

export const projectIntakeFormList = defineQuery({
  name: 'projects.intake_form.list',
  input: zProjectIntakeFormListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectIntakeFormListResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    const canWrite = canWriteProject(ctx.role, project.status);
    const canManage = canManageProject(ctx.role, userId, project.owner_user_id);
    const now = new Date();

    const rows = await ctx.trx
      .selectFrom('ludy_projects.project_intake_form')
      .select([
        'id',
        'project_id',
        'title',
        'description',
        'allowed_fields',
        'custom_questions',
        'expires_at',
        'revoked_at',
        'created_by',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .execute();

    const creatorIds = [...new Set(rows.map((r) => r.created_by))];
    const profiles = await memberProfilesMap(ctx.trx, creatorIds);

    return {
      projectId: project.id,
      canWrite,
      canManage,
      forms: rows.map((row) => {
        const profile = profiles.get(row.created_by);
        const creatorName = profile?.displayName ?? profile?.email ?? null;
        const canManageForm = canManage || row.created_by === userId;
        return toIntakeFormItem(row, now, canManageForm, creatorName);
      }),
    };
  },
});

export const projectIntakeFormCreate = defineCommand({
  name: 'projects.intake_form.create',
  input: zProjectIntakeFormCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  noIdempotency: true,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_intake_form', [
      'org_id',
      'project_id',
      'title',
      'description',
      'allowed_fields',
      'custom_questions',
      'token_hash',
      'expires_at',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.project', id: input.projectId }),
  handler: async (ctx, input): Promise<ProjectIntakeFormCreateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);

    const existing = await ctx.trx
      .selectFrom('ludy_projects.project_intake_form')
      .select(({ fn }) => fn.countAll<string>().as('n'))
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('revoked_at', 'is', null)
      .executeTakeFirst();
    if (Number(existing?.n ?? 0) >= PROJECT_INTAKE_FORMS_MAX) {
      throw new DomainError(
        'PROJECT_INTAKE_FORMS_MAX',
        422,
        `Mỗi dự án chỉ tạo tối đa ${PROJECT_INTAKE_FORMS_MAX} liên kết biểu mẫu đang hoạt động`,
      );
    }

    const token = randomBytes(32).toString('base64url');
    const tokenHash = sha256Hex(token);
    const allowedFields = parseAllowedFields(input.allowedFields);
    const customQuestions = normalizeCustomQuestions(input.customQuestions);
    const expiresAt =
      input.expiresInDays !== undefined && input.expiresInDays !== null
        ? new Date(ctx.now.getTime() + input.expiresInDays * 24 * 60 * 60 * 1000)
        : null;
    const description =
      input.description !== undefined && input.description !== null && input.description.trim().length > 0
        ? input.description.trim()
        : null;

    const inserted = await ctx.trx
      .insertInto('ludy_projects.project_intake_form')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        title: input.title.trim(),
        description,
        allowed_fields: JSON.stringify(allowedFields),
        custom_questions: JSON.stringify(customQuestions),
        token_hash: tokenHash,
        expires_at: expiresAt,
        revoked_at: null,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning([
        'id',
        'project_id',
        'title',
        'description',
        'allowed_fields',
        'custom_questions',
        'expires_at',
        'revoked_at',
        'created_by',
        'created_at',
        'updated_at',
      ])
      .executeTakeFirstOrThrow();

    const profiles = await memberProfilesMap(ctx.trx, [userId]);
    const creatorName = profiles.get(userId)?.displayName ?? profiles.get(userId)?.email ?? null;
    const hasExpiry = expiresAt !== null;

    ctx.audit({
      projectId: project.id,
      intakeFormId: inserted.id,
      hasExpiry,
      customQuestionCount: customQuestions.length,
    });
    await ctx.emit('projects.intake_form.created', {
      projectId: project.id,
      intakeFormId: inserted.id,
    });

    return {
      form: toIntakeFormItem(inserted, ctx.now, true, creatorName),
      token,
      intakePath: `${PROJECT_INTAKE_PAGE_PREFIX}/${token}`,
    };
  },
});

export const projectIntakeFormUpdate = defineCommand({
  name: 'projects.intake_form.update',
  input: zProjectIntakeFormUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_intake_form', [
      'title',
      'description',
      'allowed_fields',
      'custom_questions',
      'expires_at',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.project_intake_form', id: input.intakeFormId }),
  handler: async (ctx, input): Promise<ProjectIntakeFormUpdateResult> => {
    const userId = userOf(ctx.actor);
    const existing = await loadIntakeForm(ctx.trx, ctx.orgId, input.intakeFormId, true);
    const project = await loadProject(ctx.trx, ctx.orgId, existing.project_id, false);
    assertNotArchived(project);

    const canManage = canManageProject(ctx.role, userId, project.owner_user_id) || existing.created_by === userId;
    if (!canManage) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người tạo hoặc quản trị viên mới có thể chỉnh sửa biểu mẫu này');
    }
    if (existing.revoked_at !== null) {
      throw new DomainError('PROJECT_INTAKE_FORM_REVOKED', 409, 'Không thể chỉnh sửa biểu mẫu đã bị thu hồi');
    }

    const patch: {
      title?: string;
      description?: string | null;
      allowed_fields?: string;
      custom_questions?: string;
      expires_at?: Date | null;
      updated_at: Date;
    } = {
      updated_at: ctx.now,
    };

    if (input.title !== undefined) {
      patch.title = input.title.trim();
    }
    if (input.description !== undefined) {
      patch.description =
        input.description !== null && input.description.trim().length > 0 ? input.description.trim() : null;
    }
    if (input.allowedFields !== undefined) {
      patch.allowed_fields = JSON.stringify(parseAllowedFields(input.allowedFields));
    }
    let nextQuestionCount = parseCustomQuestions(existing.custom_questions).length;
    if (input.customQuestions !== undefined) {
      const normalized = normalizeCustomQuestions(input.customQuestions);
      patch.custom_questions = JSON.stringify(normalized);
      nextQuestionCount = normalized.length;
    }
    if (input.clearExpiry === true || input.expiryDays === null) {
      patch.expires_at = null;
    } else if (input.expiryDays !== undefined) {
      patch.expires_at = new Date(ctx.now.getTime() + input.expiryDays * 24 * 60 * 60 * 1000);
    }

    const updated = await ctx.trx
      .updateTable('ludy_projects.project_intake_form')
      .set(patch)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returning(['id', 'project_id', 'expires_at', 'revoked_at', 'updated_at'])
      .executeTakeFirstOrThrow();

    ctx.audit({
      projectId: updated.project_id,
      intakeFormId: updated.id,
      hasExpiry: updated.expires_at !== null,
      customQuestionCount: nextQuestionCount,
    });
    await ctx.emit('projects.intake_form.updated', {
      projectId: updated.project_id,
      intakeFormId: updated.id,
    });

    // Return PII-free metadata so idempotency_key.response never caches title, description, or customQuestions.
    return {
      id: updated.id,
      projectId: updated.project_id,
      state: formState(updated.revoked_at, updated.expires_at, ctx.now),
      expiresAt: updated.expires_at ? toIso(updated.expires_at) : null,
      updatedAt: toIso(updated.updated_at),
    };
  },
});

export const projectIntakeFormRevoke = defineCommand({
  name: 'projects.intake_form.revoke',
  input: zProjectIntakeFormRevokeInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  runsWhenOff: 'Revokes a public project intake form link while Projects is switched off (#8342)',
  writes: [tableWrite(TABLES, 'ludy_projects', 'project_intake_form', ['revoked_at', 'updated_at'])],
  target: (input) => ({ type: 'projects.project_intake_form', id: input.intakeFormId }),
  handler: async (ctx, input): Promise<ProjectIntakeFormMutateResult> => {
    const userId = userOf(ctx.actor);
    const existing = await loadIntakeForm(ctx.trx, ctx.orgId, input.intakeFormId, true);
    const project = await loadProject(ctx.trx, ctx.orgId, existing.project_id, false);
    const canManage = canManageProject(ctx.role, userId, project.owner_user_id) || existing.created_by === userId;
    if (!canManage) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người tạo hoặc quản trị viên mới có thể thu hồi biểu mẫu này');
    }

    const alreadyRevoked = existing.revoked_at !== null;
    const updated = alreadyRevoked
      ? existing
      : await ctx.trx
          .updateTable('ludy_projects.project_intake_form')
          .set({
            revoked_at: ctx.now,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existing.id)
          .returning([
            'id',
            'project_id',
            'title',
            'description',
            'allowed_fields',
            'expires_at',
            'revoked_at',
            'created_by',
            'created_at',
            'updated_at',
          ])
          .executeTakeFirstOrThrow();

    const profiles = await memberProfilesMap(ctx.trx, [updated.created_by]);
    const creatorName = profiles.get(updated.created_by)?.displayName ?? profiles.get(updated.created_by)?.email ?? null;

    ctx.audit({
      projectId: updated.project_id,
      intakeFormId: updated.id,
      alreadyRevoked,
    });
    if (!alreadyRevoked) {
      await ctx.emit('projects.intake_form.revoked', {
        projectId: updated.project_id,
        intakeFormId: updated.id,
      });
    }

    // Omit custom_questions PII from revoke's idempotency-cached response.
    return {
      form: toIntakeFormItem({ ...updated, custom_questions: [] }, ctx.now, true, creatorName),
    };
  },
});

export const projectIntakeFormCommands = [
  projectIntakeFormCreate,
  projectIntakeFormUpdate,
  projectIntakeFormRevoke,
] as const;
export const projectIntakeFormQueries = [projectIntakeFormList] as const;
