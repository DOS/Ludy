// SPDX-License-Identifier: AGPL-3.0-only
// Per-project single-issue templates on ludy_projects.project_issue_template (#6340, parent #6290, ADR-0064).
// Owner/admin/project-owner write authorization matches project_milestone; read-time label intersection
// pairs with the DB AFTER DELETE trigger on project_label so deleted labels never appear on templates.
import { sql } from 'kysely';
import {
  PROJECT_ISSUE_TEMPLATES_MAX,
  REBALANCE_AT,
  auditValue,
  keyBetween,
  spreadKeys,
  tableWrite,
  zProjectIssueTemplateCreateInput,
  zProjectIssueTemplateDeleteInput,
  zProjectIssueTemplateUpdateInput,
  zProjectIssueTemplatesListInput,
  type ProjectIssueTemplate,
  type ProjectIssueTemplateDeleteResult,
  type ProjectIssueTemplateMutateResult,
  type ProjectIssueTemplatesListResult,
  type ProjectTaskIssueType,
  type ProjectTaskPriority,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext } from '@ludy/kernel-runtime';
import { validateProjectLabelIds } from './labels.ts';
import { projectsManifest } from './manifest.ts';
import { READERS, WRITERS, assertCanManage, assertNotArchived, loadProject, userOf, type Trx } from './shared.ts';

const TABLES = projectsManifest.tables;
const PROJECT_ISSUE_TEMPLATE = TABLES.ludy_projects.project_issue_template;

const projectTarget = (input: { projectId: string }) => ({ type: 'projects.project', id: input.projectId });

const issueTemplateNotFound = () =>
  new DomainError('ISSUE_TEMPLATE_NOT_FOUND', 404, 'Không tìm thấy mẫu công việc này trong dự án');

interface IssueTemplateRow {
  id: string;
  project_id: string;
  name: string;
  issue_type: ProjectTaskIssueType;
  default_priority: ProjectTaskPriority;
  default_label_ids: string[] | null;
  title_prefix: string | null;
  body_template: string | null;
  sort_key: string;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function toIssueTemplateView(row: IssueTemplateRow, liveLabelIds?: ReadonlySet<string>): ProjectIssueTemplate {
  const rawLabelIds = row.default_label_ids ?? [];
  const defaultLabelIds = liveLabelIds ? rawLabelIds.filter((id) => liveLabelIds.has(id)) : rawLabelIds;
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    issueType: row.issue_type,
    defaultPriority: row.default_priority,
    defaultLabelIds,
    titlePrefix: row.title_prefix,
    bodyTemplate: row.body_template,
    sortKey: row.sort_key,
    createdBy: row.created_by,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function bodyTemplateOf(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value.length === 0 ? null : value;
}

async function loadProjectLabelIdSet(trx: Trx, orgId: string, projectId: string): Promise<Set<string>> {
  const rows = await trx
    .selectFrom('ludy_projects.project_label')
    .select('id')
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .execute();
  return new Set(rows.map((r) => r.id));
}

export async function loadProjectIssueTemplates(
  trx: Trx,
  orgId: string,
  projectId: string,
): Promise<ProjectIssueTemplate[]> {
  const rows = await trx
    .selectFrom('ludy_projects.project_issue_template')
    .select([
      'id',
      'project_id',
      'name',
      'issue_type',
      'default_priority',
      'default_label_ids',
      'title_prefix',
      'body_template',
      'sort_key',
      'created_by',
      'created_at',
      'updated_at',
    ])
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .orderBy('sort_key', 'asc')
    .orderBy('id', 'asc')
    .execute();
  if (rows.length === 0) return [];
  const hasAnyLabels = rows.some((r) => (r.default_label_ids?.length ?? 0) > 0);
  const liveLabelIds = hasAnyLabels ? await loadProjectLabelIdSet(trx, orgId, projectId) : new Set<string>();
  return rows.map((row) => toIssueTemplateView(row, liveLabelIds));
}

export async function loadIssueTemplateForTaskCreate(
  trx: Trx,
  orgId: string,
  projectId: string,
  templateId: string,
): Promise<ProjectIssueTemplate> {
  const row = await trx
    .selectFrom('ludy_projects.project_issue_template')
    .select([
      'id',
      'project_id',
      'name',
      'issue_type',
      'default_priority',
      'default_label_ids',
      'title_prefix',
      'body_template',
      'sort_key',
      'created_by',
      'created_at',
      'updated_at',
    ])
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .where('id', '=', templateId)
    .executeTakeFirst();
  if (!row) throw issueTemplateNotFound();
  const liveLabelIds =
    (row.default_label_ids?.length ?? 0) > 0 ? await loadProjectLabelIdSet(trx, orgId, projectId) : new Set<string>();
  return toIssueTemplateView(row, liveLabelIds);
}

async function nextIssueTemplateSortKey(
  ctx: CommandContext,
  projectId: string,
  existing: ReadonlyArray<{ id: string; sort_key: string }>,
): Promise<string> {
  const last = existing.length > 0 ? existing[existing.length - 1]!.sort_key : null;
  if (last === null || last.length < REBALANCE_AT) {
    const candidate = keyBetween(last, null);
    if (candidate.length <= REBALANCE_AT && (last === null || last < candidate)) {
      return candidate;
    }
  }
  const keys = spreadKeys(existing.length);
  if (existing.length > 0) {
    const ids = existing.map((t) => t.id);
    await sql`UPDATE ludy_projects.project_issue_template AS pit
      SET sort_key = v.key,
          updated_at = ${ctx.now}
      FROM pg_catalog.unnest(${ids}::uuid[], ${keys}::text[]) AS v(id, key)
     WHERE pit.org_id = ${ctx.orgId}::uuid
       AND pit.project_id = ${projectId}::uuid
       AND pit.id = v.id`.execute(ctx.trx);
  }
  const latest = keys.length > 0 ? (keys[keys.length - 1] ?? null) : null;
  return keyBetween(latest, null);
}

export const projectIssueTemplateList = defineQuery({
  name: 'projects.issue_template.list',
  input: zProjectIssueTemplatesListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectIssueTemplatesListResult> => {
    userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    const templates = await loadProjectIssueTemplates(ctx.trx, ctx.orgId, project.id);
    return { projectId: project.id, templates };
  },
});

export const projectIssueTemplateCreate = defineCommand({
  name: 'projects.issue_template.create',
  input: zProjectIssueTemplateCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_issue_template', [
      'org_id',
      'project_id',
      'name',
      'issue_type',
      'default_priority',
      'default_label_ids',
      'title_prefix',
      'body_template',
      'sort_key',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectIssueTemplateMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = await ctx.trx
      .selectFrom('ludy_projects.project_issue_template')
      .select(['id', 'name', 'sort_key'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .orderBy('sort_key', 'asc')
      .orderBy('id', 'asc')
      .forUpdate()
      .execute();

    if (existing.length >= PROJECT_ISSUE_TEMPLATES_MAX) {
      throw new DomainError('PROJECT_ISSUE_TEMPLATES_MAX', 422, 'Mỗi dự án tối đa 20 mẫu công việc');
    }
    const lowerName = input.name.toLowerCase();
    if (existing.some((t) => t.name.toLowerCase() === lowerName)) {
      throw new DomainError('PROJECT_ISSUE_TEMPLATE_DUPLICATE', 409, 'Tên mẫu công việc đã tồn tại trong dự án');
    }

    const validLabelIds =
      input.defaultLabelIds !== undefined
        ? await validateProjectLabelIds(ctx.trx, ctx.orgId, project.id, input.defaultLabelIds)
        : [];
    const sortKey = await nextIssueTemplateSortKey(ctx, project.id, existing);

    const created = await ctx.trx
      .insertInto('ludy_projects.project_issue_template')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        name: input.name,
        issue_type: input.issueType ?? 'task',
        default_priority: input.defaultPriority ?? 'none',
        default_label_ids: validLabelIds,
        title_prefix: input.titlePrefix ?? null,
        body_template: bodyTemplateOf(input.bodyTemplate),
        sort_key: sortKey,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning([
        'id',
        'project_id',
        'name',
        'issue_type',
        'default_priority',
        'default_label_ids',
        'title_prefix',
        'body_template',
        'sort_key',
        'created_by',
        'created_at',
        'updated_at',
      ])
      .executeTakeFirstOrThrow();

    const template = toIssueTemplateView(created);
    ctx.audit({
      projectId: project.id,
      templateId: template.id,
      name: auditValue(PROJECT_ISSUE_TEMPLATE, 'name', template.name),
      titlePrefix: auditValue(PROJECT_ISSUE_TEMPLATE, 'title_prefix', template.titlePrefix),
      bodyTemplate: auditValue(PROJECT_ISSUE_TEMPLATE, 'body_template', template.bodyTemplate),
      issueType: template.issueType,
      defaultPriority: template.defaultPriority,
    });
    await ctx.emit('projects.issue_template.created', { projectId: project.id, templateId: template.id });
    await ctx.activity('projects.project', project.id, 'projects.issue_template.created', 'Tạo mẫu công việc mới');
    return { template };
  },
});

export const projectIssueTemplateUpdate = defineCommand({
  name: 'projects.issue_template.update',
  input: zProjectIssueTemplateUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_issue_template', [
      'name',
      'issue_type',
      'default_priority',
      'default_label_ids',
      'title_prefix',
      'body_template',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectIssueTemplateMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = await ctx.trx
      .selectFrom('ludy_projects.project_issue_template')
      .select([
        'id',
        'project_id',
        'name',
        'issue_type',
        'default_priority',
        'default_label_ids',
        'title_prefix',
        'body_template',
        'sort_key',
        'created_by',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .forUpdate()
      .execute();

    const current = existing.find((t) => t.id === input.templateId);
    if (!current) throw issueTemplateNotFound();

    const nextName = input.name !== undefined ? input.name : current.name;
    const lowerNext = nextName.toLowerCase();
    if (existing.some((t) => t.id !== current.id && t.name.toLowerCase() === lowerNext)) {
      throw new DomainError('PROJECT_ISSUE_TEMPLATE_DUPLICATE', 409, 'Tên mẫu công việc đã tồn tại trong dự án');
    }

    const liveLabelIds = await loadProjectLabelIdSet(ctx.trx, ctx.orgId, project.id);
    const nextLabelIds =
      input.defaultLabelIds !== undefined
        ? await validateProjectLabelIds(ctx.trx, ctx.orgId, project.id, input.defaultLabelIds)
        : (current.default_label_ids ?? []).filter((id) => liveLabelIds.has(id));

    const updated = await ctx.trx
      .updateTable('ludy_projects.project_issue_template')
      .set({
        name: nextName,
        issue_type: input.issueType !== undefined ? input.issueType : current.issue_type,
        default_priority: input.defaultPriority !== undefined ? input.defaultPriority : current.default_priority,
        default_label_ids: nextLabelIds,
        title_prefix: input.titlePrefix !== undefined ? input.titlePrefix : current.title_prefix,
        body_template: input.bodyTemplate !== undefined ? bodyTemplateOf(input.bodyTemplate) : current.body_template,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', current.id)
      .returning([
        'id',
        'project_id',
        'name',
        'issue_type',
        'default_priority',
        'default_label_ids',
        'title_prefix',
        'body_template',
        'sort_key',
        'created_by',
        'created_at',
        'updated_at',
      ])
      .executeTakeFirstOrThrow();

    const template = toIssueTemplateView(updated);
    ctx.audit({
      projectId: project.id,
      templateId: template.id,
      ...(input.name !== undefined ? { name: auditValue(PROJECT_ISSUE_TEMPLATE, 'name', template.name) } : {}),
      ...(input.titlePrefix !== undefined ? { titlePrefix: auditValue(PROJECT_ISSUE_TEMPLATE, 'title_prefix', template.titlePrefix) } : {}),
      ...(input.bodyTemplate !== undefined ? { bodyTemplate: auditValue(PROJECT_ISSUE_TEMPLATE, 'body_template', template.bodyTemplate) } : {}),
      issueType: template.issueType,
      defaultPriority: template.defaultPriority,
    });
    await ctx.emit('projects.issue_template.updated', { projectId: project.id, templateId: template.id });
    return { template };
  },
});

export const projectIssueTemplateDelete = defineCommand({
  name: 'projects.issue_template.delete',
  input: zProjectIssueTemplateDeleteInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_issue_template', ['org_id', 'project_id', 'id']),
    tableWrite(TABLES, 'ludy_projects', 'project', ['retainer_template_ids', 'updated_at']),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectIssueTemplateDeleteResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const deletedRows = await ctx.trx
      .deleteFrom('ludy_projects.project_issue_template')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.templateId)
      .returning('id')
      .execute();

    const deleted = deletedRows.length > 0;
    if (deleted && project.retainer_template_ids?.includes(input.templateId)) {
      const remainingTemplateIds = project.retainer_template_ids.filter((id) => id !== input.templateId);
      await ctx.trx
        .updateTable('ludy_projects.project')
        .set({
          retainer_template_ids: remainingTemplateIds.length > 0 ? remainingTemplateIds : null,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', project.id)
        .execute();
    }
    ctx.audit({ projectId: project.id, templateId: input.templateId, deleted });
    if (deleted) {
      await ctx.emit('projects.issue_template.deleted', { projectId: project.id, templateId: input.templateId });
    }
    return { projectId: project.id, templateId: input.templateId, deleted };
  },
});

export const projectIssueTemplateCommands = [
  projectIssueTemplateCreate,
  projectIssueTemplateUpdate,
  projectIssueTemplateDelete,
] as const;
export const projectIssueTemplateQueries = [projectIssueTemplateList] as const;
