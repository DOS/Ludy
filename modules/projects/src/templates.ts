// SPDX-License-Identifier: AGPL-3.0-only
// Project templates (#2607, #4908, #8533): 8 built-in SME playbook packs plus custom org templates.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  DEFAULT_TIME_ZONE,
  PROJECT_LIST_LIMIT,
  PROJECT_TASK_TITLE_MAX,
  PROJECT_TEMPLATE_TASK_DESCRIPTION_MAX,
  PROJECT_TEMPLATE_TASK_DUE_OFFSET_MAX,
  PROJECT_TEMPLATE_TASKS_MAX,
  auditValue,
  spreadKeys,
  tableWrite,
  todoDueInstant,
  zonedDate,
  zId,
  zProjectCreateFromTemplateInput,
  zProjectTemplateArchiveInput,
  zProjectTemplateCreateInput,
  zProjectTemplateListInput,
  zProjectTemplateTaskItem,
  type BuiltinProjectTemplateKey,
  type ProjectCreateFromTemplateResult,
  type ProjectStatus,
  type ProjectTemplateArchiveResult,
  type ProjectTemplateCreateResult,
  type ProjectTemplateListResult,
  type ProjectTemplateMilestoneSpec,
  type ProjectTemplateSummary,
  type ProjectTemplateTaskItem,
  type ProjectVisibility,
} from '@ludy/kernel-contract';
import { assertAutomationActor } from '@ludy/kernel';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { insertProjectColumns, resolveTaskColumnId, type DefaultColumnSpec } from './columns.ts';
import { projectsManifest } from './manifest.ts';
import { STARTER_TEMPLATES, type StarterPlaybookSopNote } from './playbook-catalog.ts';
import { addLocalDays, daysBetweenLocalDates } from './recurring.ts';
import {
  READERS,
  WRITERS,
  assertCanManage,
  assertCanSetPrivateVisibility,
  assertOrgMembers,
  descriptionOf,
  loadProject,
  resolveCreateMemberIds,
  userOf,
  type ProjectRow,
} from './shared.ts';

const TABLES = projectsManifest.tables;
const PROJECT = TABLES.ludy_projects.project;

export type { StarterPlaybookSopNote } from './playbook-catalog.ts';

export function starterPlaybookSopNotes(
  builtinKey: BuiltinProjectTemplateKey,
  language: 'vi' | 'en' = 'vi',
): StarterPlaybookSopNote[] {
  const entry = STARTER_TEMPLATES.find((t) => t.key === builtinKey);
  if (!entry) return [];
  const localized = language === 'en' ? entry.en : entry.vi;
  return localized.starterSopNotes.map((note) => ({
    ...note,
    tags: [...note.tags],
  }));
}

export function starterProjectTemplates(language: 'vi' | 'en' = 'vi'): ProjectTemplateSummary[] {
  return STARTER_TEMPLATES.map((entry) => {
    const localized = language === 'en' ? entry.en : entry.vi;
    const defaultMilestones = localized.defaultMilestones.map((m) => ({ ...m }));
    const starterSopPreviews = localized.starterSopNotes.map((s) => ({
      key: s.key,
      title: s.title,
      summary: s.summary,
      tags: [...s.tags],
    }));
    return {
      id: entry.key,
      source: 'builtin',
      builtinKey: entry.key,
      category: entry.category,
      name: localized.name,
      description: localized.description,
      status: 'active',
      tasks: localized.tasks.map((t) => ({ ...t })),
      taskCount: localized.tasks.length,
      ...(entry.defaultColumns
        ? {
            defaultColumns: entry.defaultColumns.map((col) => ({
              name: language === 'en' ? col.en : col.vi,
              taskStatus: col.taskStatus,
              color: col.color,
            })),
          }
        : {}),
      defaultMilestones,
      milestoneCount: defaultMilestones.length,
      starterSopCount: starterSopPreviews.length,
      starterSopPreviews,
      canManage: false,
      createdAt: null,
      updatedAt: null,
    };
  });
}

function normalizeTemplateTask(item: ProjectTemplateTaskItem): ProjectTemplateTaskItem {
  const title = item.title.trim().slice(0, PROJECT_TASK_TITLE_MAX);
  const rawDesc = item.description?.trim();
  const description = rawDesc ? rawDesc.slice(0, PROJECT_TEMPLATE_TASK_DESCRIPTION_MAX) : undefined;
  const dueOffsetDays =
    item.dueOffsetDays !== undefined && item.dueOffsetDays !== null
      ? Math.max(0, Math.min(PROJECT_TEMPLATE_TASK_DUE_OFFSET_MAX, Math.trunc(item.dueOffsetDays)))
      : undefined;
  return {
    title,
    ...(description !== undefined ? { description } : {}),
    ...(dueOffsetDays !== undefined ? { dueOffsetDays } : {}),
    ...(item.tainted === true ? { tainted: true } : {}),
  };
}

export function parseStoredTemplateTasks(raw: unknown): ProjectTemplateTaskItem[] {
  const parsed = z.array(zProjectTemplateTaskItem).safeParse(raw);
  return parsed.success ? parsed.data.map(normalizeTemplateTask) : [];
}

function clampOffsetDays(days: number): number {
  return Math.max(0, Math.min(PROJECT_TEMPLATE_TASK_DUE_OFFSET_MAX, days));
}

export const projectTemplateList = defineQuery({
  name: 'projects.template.list',
  input: zProjectTemplateListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectTemplateListResult> => {
    const userId = userOf(ctx.actor);
    const canWrite = ctx.role !== null && ctx.role !== 'viewer';
    const starters = starterProjectTemplates(input.language ?? 'vi');

    let q = ctx.trx
      .selectFrom('ludy_projects.project')
      .select(['id', 'name', 'description', 'owner_user_id', 'status', 'template_tasks', 'created_at', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('is_template', '=', true);

    if (!input.includeArchived) {
      q = q.where('status', '<>', 'archived');
    }

    const rows = await q
      .orderBy('updated_at', 'desc')
      .orderBy('id', 'desc')
      .limit(PROJECT_LIST_LIMIT)
      .execute();

    const custom: ProjectTemplateSummary[] = rows.map((r) => {
      const tasks = parseStoredTemplateTasks(r.template_tasks);
      const canManage =
        ctx.role === 'owner' ||
        ctx.role === 'admin' ||
        (ctx.role !== null && ctx.role !== 'viewer' && r.owner_user_id === userId);
      return {
        id: r.id,
        source: 'custom',
        builtinKey: null,
        name: r.name,
        description: r.description,
        status: r.status as ProjectStatus,
        tasks,
        taskCount: tasks.length,
        canManage,
        createdAt: new Date(r.created_at).toISOString(),
        updatedAt: new Date(r.updated_at).toISOString(),
      };
    });

    return {
      templates: [...starters, ...custom],
      canWrite,
    };
  },
});

export const projectTemplateCreate = defineCommand({
  name: 'projects.template.create',
  input: zProjectTemplateCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project', [
      'org_id',
      'name',
      'description',
      'owner_user_id',
      'status',
      'is_template',
      'template_tasks',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<ProjectTemplateCreateResult> => {
    const userId = userOf(ctx.actor);
    const tz = input.timeZone ?? DEFAULT_TIME_ZONE;
    let items: ProjectTemplateTaskItem[] = [];

    if (input.sourceProjectId !== undefined) {
      const source = await loadProject(ctx.trx, ctx.orgId, input.sourceProjectId, 'share');
      if (source.visibility === 'private') {
        throw new DomainError(
          'PROJECT_PRIVATE_TEMPLATE_FORBIDDEN',
          422,
          'Dự án riêng tư không thể lưu thành mẫu dùng chung cho toàn công ty',
        );
      }
      // Query ludy_kernel.task directly in caller's ctx.trx so le_scope RLS hides out-of-entity tasks from snapshot.
      const rows = await ctx.trx
        .selectFrom('ludy_projects.project_task as pt')
        .innerJoin('ludy_kernel.task as t', (join) =>
          join.onRef('t.org_id', '=', 'pt.org_id').onRef('t.id', '=', 'pt.task_id'),
        )
        .select(['t.id', 't.title', 't.description', 't.due', 't.tainted'])
        .where('pt.org_id', '=', ctx.orgId)
        .where('pt.project_id', '=', input.sourceProjectId)
        .where('t.status', '<>', 'cancelled')
        // A task made from a meeting (a meetings.* source_ref, `via` on a recurring occurrence or roadmap/template task, or a roadmap item supported by a meetings.meeting signal)
        // is not a step of a reusable plan: its title is what was said in a meeting whose audience is not the template's (nor all org members who can list templates).
        // Leaving it out ensures tasks instantiated from the template never inherit a meeting-derived title without provenance (#6107, #6163).
        .where(
          sql<boolean>`NOT COALESCE(
            pg_catalog.jsonb_typeof(t.source_ref) = 'object'
            AND (
              pg_catalog.left(t.source_ref ->> 'type', 9) = 'meetings.'
              OR pg_catalog.left(t.source_ref ->> 'via', 9) = 'meetings.'
              OR (
                t.source_ref ->> 'type' = 'projects.roadmap_item'
                AND EXISTS (
                  WITH RECURSIVE chain(item_id) AS (
                    SELECT CASE
                      WHEN pg_catalog.lower(t.source_ref ->> 'id') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                        THEN (pg_catalog.lower(t.source_ref ->> 'id'))::uuid
                    END
                    UNION
                    SELECT i.merged_into_item_id
                    FROM chain c
                    JOIN ludy_projects.roadmap_item i
                      ON i.org_id = t.org_id
                     AND i.id = c.item_id
                    WHERE i.merged_into_item_id IS NOT NULL
                  )
                  SELECT 1
                  FROM chain c
                  JOIN ludy_projects.roadmap_signal rs
                    ON rs.org_id = t.org_id
                   AND rs.roadmap_item_id = c.item_id
                  WHERE rs.source_type = 'meetings.meeting'
                )
              )
            ),
            false
          )`,
        )
        .orderBy('pt.sort_key', 'asc')
        .orderBy('t.due', 'asc')
        .orderBy('t.created_at', 'asc')
        .orderBy('t.id', 'asc')
        .limit(PROJECT_TEMPLATE_TASKS_MAX + 1)
        .execute();

      if (rows.length > PROJECT_TEMPLATE_TASKS_MAX) {
        throw new DomainError(
          'PROJECT_TEMPLATE_TOO_MANY_TASKS',
          422,
          `Mẫu dự án tối đa ${PROJECT_TEMPLATE_TASKS_MAX} công việc`,
        );
      }

      const localDates = rows.map((r) => (r.due === null ? null : zonedDate(tz, new Date(r.due).getTime())));
      const dated = localDates.filter((d): d is string => d !== null);
      const anchorDate = dated.length > 0 ? dated.reduce((min, cur) => (cur < min ? cur : min)) : null;

      items = rows.map((r, index) => {
        const dueDate = localDates[index];
        const dueOffsetDays =
          dueDate !== null && dueDate !== undefined && anchorDate !== null
            ? clampOffsetDays(daysBetweenLocalDates(dueDate, anchorDate))
            : undefined;
        return normalizeTemplateTask({
          title: r.title,
          description: r.description ?? undefined,
          ...(dueOffsetDays !== undefined ? { dueOffsetDays } : {}),
          ...(r.tainted ? { tainted: true } : {}),
        });
      });
    } else {
      items = (input.tasks ?? []).map((item) => normalizeTemplateTask({ ...item, tainted: false }));
    }

    if (items.length > PROJECT_TEMPLATE_TASKS_MAX) {
      throw new DomainError(
        'PROJECT_TEMPLATE_TOO_MANY_TASKS',
        422,
        `Mẫu dự án tối đa ${PROJECT_TEMPLATE_TASKS_MAX} công việc`,
      );
    }

    const description = descriptionOf(input.description);
    const created = await ctx.trx
      .insertInto('ludy_projects.project')
      .values({
        org_id: ctx.orgId,
        name: input.name,
        description,
        owner_user_id: userId,
        status: 'active',
        is_template: true,
        template_tasks: JSON.stringify(items),
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    ctx.audit({
      templateId: created.id,
      name: auditValue(PROJECT, 'name', input.name),
      description: auditValue(PROJECT, 'description', description),
      taskCount: items.length,
      sourceProjectId: input.sourceProjectId ?? null,
    });
    await ctx.emit('projects.template.created', { templateId: created.id, taskCount: items.length });
    await ctx.activity('projects.project', created.id, 'projects.template.created', 'Tạo mẫu dự án');
    return { templateId: created.id, taskCount: items.length };
  },
});

export const projectTemplateArchive = defineCommand({
  name: 'projects.template.archive',
  input: zProjectTemplateArchiveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [tableWrite(TABLES, 'ludy_projects', 'project', ['status', 'updated_at'])],
  target: (input) => ({ type: 'projects.project', id: input.templateId }),
  handler: async (ctx, input): Promise<ProjectTemplateArchiveResult> => {
    const userId = userOf(ctx.actor);
    const row = await ctx.trx
      .selectFrom('ludy_projects.project')
      .select([
        'id',
        'name',
        'description',
        'owner_user_id',
        'status',
        'visibility',
        'cycles_enabled',
        'cycle_duration_weeks',
        'points_enabled',
        'billing_mode',
        'budget_amount',
        'budget_currency',
        'budget_hours',
        'default_hourly_cost_rate',
        'cost_alert_tier',
        'margin_negative_alerted',
        'client_party_id',
        'crm_quote_id',
        'crm_deal_id',
        'crm_sales_order_id',
        'start_on',
        'target_on',
        'health_status',
        'hr_okr_objective_id',
        'hr_okr_key_result_id',
        'retainer_cadence',
        'retainer_hours_cap',
        'retainer_fee_amount',
        'retainer_fee_currency',
        'retainer_rollover_mode',
        'retainer_rollover_cap_hours',
        'retainer_auto_rollover',
        'retainer_next_cycle_on',
        'retainer_renewal_on',
        'retainer_template_ids',
        'created_by',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.templateId)
      .where('is_template', '=', true)
      .forUpdate()
      .executeTakeFirst();
    if (!row) {
      throw new DomainError('PROJECT_TEMPLATE_NOT_FOUND', 404, 'Không tìm thấy mẫu dự án này');
    }
    const projectRow: ProjectRow = {
      ...row,
      status: row.status as ProjectStatus,
      visibility: row.visibility as ProjectVisibility,
    };
    assertCanManage(ctx, projectRow, userId);

    if (projectRow.status !== 'archived') {
      await ctx.trx
        .updateTable('ludy_projects.project')
        .set({ status: 'archived', updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', projectRow.id)
        .execute();
    }

    ctx.audit({ templateId: projectRow.id, status: 'archived' });
    await ctx.emit('projects.template.archived', { templateId: projectRow.id });
    await ctx.activity('projects.project', projectRow.id, 'projects.template.archived', 'Lưu trữ mẫu dự án');
    return { templateId: projectRow.id, status: 'archived' };
  },
});

export const projectCreateFromTemplate = defineCommand({
  name: 'projects.project.create_from_template',
  input: zProjectCreateFromTemplateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  // Calls kernel.task.create inside the same transaction for each template task, so omits writes (human-only).
  handler: async (ctx, input): Promise<ProjectCreateFromTemplateResult> => {
    const userId = userOf(ctx.actor);
    const tz = input.timeZone ?? DEFAULT_TIME_ZONE;
    const language = input.language ?? 'vi';

    let templateName: string;
    let templateDescription: string | null;
    let templateItems: ProjectTemplateTaskItem[];
    let starterColumnSpecs: ReadonlyArray<DefaultColumnSpec> | undefined;
    let starterMilestones: ReadonlyArray<ProjectTemplateMilestoneSpec> = [];

    if (input.builtinKey !== undefined) {
      const entry = STARTER_TEMPLATES.find((t) => t.key === input.builtinKey);
      const starter = starterProjectTemplates(language).find((t) => t.builtinKey === input.builtinKey);
      if (!starter || !entry) {
        throw new DomainError('PROJECT_TEMPLATE_NOT_FOUND', 404, 'Không tìm thấy mẫu dự án này');
      }
      templateName = starter.name;
      templateDescription = starter.description;
      templateItems = starter.tasks;
      starterColumnSpecs = entry.defaultColumns;
      starterMilestones = starter.defaultMilestones ?? [];
    } else {
      const row = await ctx.trx
        .selectFrom('ludy_projects.project')
        .select(['id', 'name', 'description', 'status', 'template_tasks'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.templateId!)
        .where('is_template', '=', true)
        .where('visibility', '=', 'org')
        .executeTakeFirst();
      if (!row) {
        throw new DomainError('PROJECT_TEMPLATE_NOT_FOUND', 404, 'Không tìm thấy mẫu dự án này');
      }
      if (row.status === 'archived') {
        throw new DomainError('PROJECT_TEMPLATE_ARCHIVED', 409, 'Mẫu dự án này đã được lưu trữ');
      }
      templateName = row.name;
      templateDescription = row.description;
      templateItems = parseStoredTemplateTasks(row.template_tasks);
    }

    const ownerUserId = input.ownerUserId ?? userId;
    const visibility = input.visibility ?? 'org';
    assertCanSetPrivateVisibility(ctx, ownerUserId, userId, visibility);
    const memberIds = resolveCreateMemberIds(visibility, input.memberUserIds, userId, ownerUserId);
    const checkIds = [...new Set([ownerUserId, ...memberIds])];
    const orgRoles = await assertOrgMembers(ctx.trx, ctx.orgId, checkIds);
    if (orgRoles.get(ownerUserId) === 'viewer') {
      throw new DomainError('PROJECT_OWNER_FORBIDDEN', 422, 'Người chỉ có quyền xem không thể phụ trách dự án');
    }

    const projectName = input.name ?? templateName;
    const projectDescription =
      input.description !== undefined ? descriptionOf(input.description) : descriptionOf(templateDescription);
    const startDate = input.startDate ?? zonedDate(tz, ctx.now.getTime());

    // Create kernel tasks before inserting project/project_task so position -> project lock order stays consistent.
    const taskIds: string[] = [];
    for (const item of templateItems) {
      const dueDate =
        item.dueOffsetDays !== undefined && item.dueOffsetDays !== null
          ? addLocalDays(startDate, item.dueOffsetDays)
          : null;
      const due = dueDate ? new Date(todoDueInstant(dueDate, '23:59', tz)).toISOString() : undefined;
      const { taskId } = await ctx.run<{ taskId: string }>('kernel.task.create_from_template', {
        templateId: input.templateId ?? null,
        title: item.title,
        description: item.description ?? null,
        due: due ?? null,
        tainted: item.tainted === true,
      });
      taskIds.push(taskId);
    }

    const created = await ctx.trx
      .insertInto('ludy_projects.project')
      .values({
        org_id: ctx.orgId,
        name: projectName,
        description: projectDescription,
        owner_user_id: ownerUserId,
        status: 'active',
        visibility,
        is_template: false,
        template_tasks: '[]',
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    if (memberIds.length > 0) {
      await ctx.trx
        .insertInto('ludy_projects.project_member')
        .values(
          memberIds.map((uid) => ({
            org_id: ctx.orgId,
            project_id: created.id,
            user_id: uid,
            created_at: ctx.now,
          })),
        )
        .execute();
    }

    const createdColumns =
      starterColumnSpecs && starterColumnSpecs.length > 0
        ? await insertProjectColumns(ctx, created.id, starterColumnSpecs, language)
        : [];
    const defaultTodoColumnId = resolveTaskColumnId(createdColumns, null, 'todo');

    let createdMilestonesCount = 0;
    if (starterMilestones.length > 0) {
      const milestoneKeys = spreadKeys(starterMilestones.length);
      await ctx.trx
        .insertInto('ludy_projects.project_milestone')
        .values(
          starterMilestones.map((ms, i) => ({
            org_id: ctx.orgId,
            project_id: created.id,
            name: ms.name.trim(),
            description: null,
            target_on: addLocalDays(startDate, ms.dueOffsetDays),
            status: 'open',
            sort_key: milestoneKeys[i]!,
            created_by: userId,
            created_at: ctx.now,
            updated_at: ctx.now,
          })),
        )
        .execute();
      createdMilestonesCount = starterMilestones.length;
    }

    if (taskIds.length > 0) {
      const keys = spreadKeys(taskIds.length);
      await ctx.trx
        .insertInto('ludy_projects.project_task')
        .values(
          taskIds.map((taskId, i) => ({
            org_id: ctx.orgId,
            project_id: created.id,
            task_id: taskId,
            column_id: defaultTodoColumnId,
            sort_key: keys[i] ?? null,
            added_by: userId,
            created_at: ctx.now,
          })),
        )
        .execute();
    }

    ctx.audit({
      projectId: created.id,
      name: auditValue(PROJECT, 'name', projectName),
      description: auditValue(PROJECT, 'description', projectDescription),
      templateId: input.templateId ?? null,
      builtinKey: input.builtinKey ?? null,
      visibility,
      taskCount: taskIds.length,
      ...(createdColumns.length > 0 ? { columnCount: createdColumns.length } : {}),
      ...(createdMilestonesCount > 0 ? { milestoneCount: createdMilestonesCount } : {}),
    });
    await ctx.emit('projects.project.created', { projectId: created.id, ownerUserId });
    await ctx.activity('projects.project', created.id, 'projects.project.created', 'Tạo dự án từ mẫu');
    return { projectId: created.id, taskIds, createdMilestonesCount };
  },
});

// SystemActor flow action adapter (#13408, docs/plan/ludy-flows.md §6.1): instantiates a project from a built-in
// or custom org template on behalf of a live verified owner/admin actingUserId, propagating tainted and legalEntityId
// onto every created task via kernel.flow.create_task.
export const flowProjectCreateFromTemplate = defineCommand({
  name: 'projects.flow.create_project_from_template',
  input: z
    .strictObject({
      actingUserId: zId,
      flowId: zId,
      flowRunId: zId,
      templateId: zId.optional(),
      builtinKey: z.string().trim().min(1).max(64).optional(),
      name: z.string().trim().min(1).max(200).optional(),
      description: z.string().max(4000).nullable().optional(),
      ownerUserId: zId.optional(),
      legalEntityId: zId.nullable().optional(),
      startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      timeZone: z.string().trim().min(1).max(64).optional(),
      language: z.enum(['vi', 'en']).optional(),
      tainted: z.boolean(),
    })
    .refine((v) => (v.templateId !== undefined) !== (v.builtinKey !== undefined), {
      message: 'Cần chọn đúng một mẫu dự án (templateId hoặc builtinKey)',
    }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<ProjectCreateFromTemplateResult> => {
    await assertAutomationActor(ctx, input.actingUserId, ['owner', 'admin'], input.legalEntityId ?? null);
    const tz = input.timeZone ?? DEFAULT_TIME_ZONE;
    const language = input.language ?? 'vi';

    let templateName: string;
    let templateDescription: string | null;
    let templateItems: ProjectTemplateTaskItem[];
    let starterColumnSpecs: ReadonlyArray<DefaultColumnSpec> | undefined;
    let starterMilestones: ReadonlyArray<ProjectTemplateMilestoneSpec> = [];

    if (input.builtinKey !== undefined) {
      const entry = STARTER_TEMPLATES.find((t) => t.key === input.builtinKey);
      const starter = starterProjectTemplates(language).find((t) => t.builtinKey === input.builtinKey);
      if (!starter || !entry) {
        throw new DomainError('PROJECT_TEMPLATE_NOT_FOUND', 404, 'Không tìm thấy mẫu dự án này');
      }
      templateName = starter.name;
      templateDescription = starter.description;
      templateItems = starter.tasks;
      starterColumnSpecs = entry.defaultColumns;
      starterMilestones = starter.defaultMilestones ?? [];
    } else {
      const row = await ctx.trx
        .selectFrom('ludy_projects.project')
        .select(['id', 'name', 'description', 'status', 'template_tasks'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.templateId!)
        .where('is_template', '=', true)
        .where('visibility', '=', 'org')
        .executeTakeFirst();
      if (!row) {
        throw new DomainError('PROJECT_TEMPLATE_NOT_FOUND', 404, 'Không tìm thấy mẫu dự án này');
      }
      if (row.status === 'archived') {
        throw new DomainError('PROJECT_TEMPLATE_ARCHIVED', 409, 'Mẫu dự án này đã được lưu trữ');
      }
      templateName = row.name;
      templateDescription = row.description;
      templateItems = parseStoredTemplateTasks(row.template_tasks);
    }

    const ownerUserId = input.ownerUserId ?? input.actingUserId;
    const orgRoles = await assertOrgMembers(ctx.trx, ctx.orgId, [ownerUserId]);
    if (orgRoles.get(ownerUserId) === 'viewer') {
      throw new DomainError('PROJECT_OWNER_FORBIDDEN', 422, 'Người chỉ có quyền xem không thể phụ trách dự án');
    }

    const projectName = input.name ?? templateName;
    const projectDescription =
      input.description !== undefined ? descriptionOf(input.description) : descriptionOf(templateDescription);
    const startDate = input.startDate ?? zonedDate(tz, ctx.now.getTime());

    const taskIds: string[] = [];
    for (const item of templateItems) {
      const dueDate =
        item.dueOffsetDays !== undefined && item.dueOffsetDays !== null
          ? addLocalDays(startDate, item.dueOffsetDays)
          : null;
      const due = dueDate ? new Date(todoDueInstant(dueDate, '23:59', tz)).toISOString() : null;
      const { taskId } = await ctx.run<{ taskId: string }>('kernel.flow.create_task', {
        actingUserId: input.actingUserId,
        flowId: input.flowId,
        flowRunId: input.flowRunId,
        title: item.title,
        description: item.description ?? null,
        assigneePositionId: null,
        due,
        status: 'todo',
        legalEntityId: input.legalEntityId ?? null,
        sourceRef: input.templateId ? { type: 'projects.template', id: input.templateId } : null,
        tainted: input.tainted || item.tainted === true,
      });
      taskIds.push(taskId);
    }

    const created = await ctx.trx
      .insertInto('ludy_projects.project')
      .values({
        org_id: ctx.orgId,
        name: projectName,
        description: projectDescription,
        owner_user_id: ownerUserId,
        status: 'active',
        visibility: 'org',
        is_template: false,
        template_tasks: '[]',
        created_by: input.actingUserId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    await ctx.trx
      .insertInto('ludy_projects.project_member')
      .values({
        org_id: ctx.orgId,
        project_id: created.id,
        user_id: ownerUserId,
        created_at: ctx.now,
      })
      .execute();

    const createdColumns =
      starterColumnSpecs && starterColumnSpecs.length > 0
        ? await insertProjectColumns(ctx, created.id, starterColumnSpecs, language)
        : [];
    const defaultTodoColumnId = resolveTaskColumnId(createdColumns, null, 'todo');

    let createdMilestonesCount = 0;
    if (starterMilestones.length > 0) {
      const milestoneKeys = spreadKeys(starterMilestones.length);
      await ctx.trx
        .insertInto('ludy_projects.project_milestone')
        .values(
          starterMilestones.map((ms, i) => ({
            org_id: ctx.orgId,
            project_id: created.id,
            name: ms.name.trim(),
            description: null,
            target_on: addLocalDays(startDate, ms.dueOffsetDays),
            status: 'open',
            sort_key: milestoneKeys[i]!,
            created_by: input.actingUserId,
            created_at: ctx.now,
            updated_at: ctx.now,
          })),
        )
        .execute();
      createdMilestonesCount = starterMilestones.length;
    }

    if (taskIds.length > 0) {
      const keys = spreadKeys(taskIds.length);
      await ctx.trx
        .insertInto('ludy_projects.project_task')
        .values(
          taskIds.map((taskId, i) => ({
            org_id: ctx.orgId,
            project_id: created.id,
            task_id: taskId,
            column_id: defaultTodoColumnId,
            sort_key: keys[i] ?? null,
            added_by: input.actingUserId,
            created_at: ctx.now,
          })),
        )
        .execute();
    }

    ctx.audit({
      projectId: created.id,
      name: auditValue(PROJECT, 'name', projectName),
      description: auditValue(PROJECT, 'description', projectDescription),
      templateId: input.templateId ?? null,
      builtinKey: input.builtinKey ?? null,
      taskCount: taskIds.length,
      flowId: input.flowId,
      flowRunId: input.flowRunId,
      actingUserId: input.actingUserId,
    });
    await ctx.emit('projects.project.created', { projectId: created.id, ownerUserId });
    await ctx.activity('projects.project', created.id, 'projects.project.created', 'Tạo dự án từ mẫu qua quy trình tự động');
    return { projectId: created.id, taskIds, createdMilestonesCount };
  },
});
