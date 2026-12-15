// SPDX-License-Identifier: AGPL-3.0-only
// Batched, RLS-safe project & task metadata lookup for live embed cards inside notes (#9088, Refs #9087).
// Runs strictly inside caller ctx.trx (project_visibility + ludy_kernel.task RLS; never system or SECURITY DEFINER).
import { sql } from 'kysely';
import {
  NOTE_EMBED_PROJECT_PREVIEW_TASKS_MAX,
  formatProjectTaskKey,
  zNoteEmbedsResolveInput,
  type NoteEmbedTaskPriority,
  type NoteEmbedTaskStatus,
  type NoteEmbeddedProject,
  type NoteEmbeddedProjectPreviewTask,
  type ProjectEmbedTaskMeta,
  type ProjectEmbedsResolveResult,
  type ProjectHealthStatus,
  type ProjectStatus,
} from '@ludy/kernel-contract';
import { defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { READERS, userOf } from './shared.ts';

function normalizeEmbedPriority(raw: string | null | undefined): NoteEmbedTaskPriority | null {
  if (raw === 'urgent' || raw === 'high' || raw === 'medium' || raw === 'low') {
    return raw;
  }
  return null;
}

async function loadVisibleEmbeddedProjects(
  ctx: QueryContext,
  projectIds: readonly string[],
): Promise<NoteEmbeddedProject[]> {
  if (projectIds.length === 0) return [];

  const projectRows = await ctx.trx
    .selectFrom('ludy_projects.project as p')
    .select(['p.id', 'p.name', 'p.status', 'p.health_status', 'p.target_on'])
    .where('p.org_id', '=', ctx.orgId)
    .where('p.is_template', '=', false)
    .where('p.id', 'in', [...projectIds])
    .execute();

  if (projectRows.length === 0) return [];
  const visibleIds = projectRows.map((p) => p.id);

  const [countsRes, previewRes] = await Promise.all([
    sql<{ project_id: string; open_n: number; done_n: number; total_n: number }>`
      SELECT pt.project_id,
             pg_catalog.count(t.id) FILTER (WHERE t.status IN ('todo', 'in_progress', 'waiting', 'in_review'))::int AS open_n,
             pg_catalog.count(t.id) FILTER (WHERE t.status = 'done')::int AS done_n,
             pg_catalog.count(t.id) FILTER (WHERE t.status <> 'cancelled')::int AS total_n
        FROM ludy_projects.project_task pt
        JOIN ludy_kernel.task t
          ON t.org_id = pt.org_id AND t.id = pt.task_id
       WHERE pt.org_id = ${ctx.orgId}::uuid
         AND pt.project_id = ANY(${visibleIds}::uuid[])
       GROUP BY pt.project_id`.execute(ctx.trx),
    sql<{
      project_id: string;
      id: string;
      title: string;
      status: string;
      priority: string | null;
      due: Date | string | null;
    }>`
      WITH ranked AS (
        SELECT pt.project_id,
               t.id,
               t.title,
               t.status,
               pt.priority,
               t.due,
               pg_catalog.row_number() OVER (
                 PARTITION BY pt.project_id
                 ORDER BY t.due ASC NULLS LAST,
                          pt.sort_key ASC NULLS LAST,
                          t.created_at ASC,
                          t.id ASC
               )::int AS rn
          FROM ludy_projects.project_task pt
          JOIN ludy_kernel.task t
            ON t.org_id = pt.org_id AND t.id = pt.task_id
         WHERE pt.org_id = ${ctx.orgId}::uuid
           AND pt.project_id = ANY(${visibleIds}::uuid[])
           AND t.status IN ('todo', 'in_progress', 'waiting', 'in_review')
      )
      SELECT project_id, id, title, status, priority, due
        FROM ranked
       WHERE rn <= ${NOTE_EMBED_PROJECT_PREVIEW_TASKS_MAX}
       ORDER BY project_id ASC, rn ASC`.execute(ctx.trx),
  ]);

  const countsByProject = new Map(countsRes.rows.map((r) => [r.project_id, r]));
  const previewByProject = new Map<string, NoteEmbeddedProjectPreviewTask[]>();
  for (const row of previewRes.rows) {
    const list = previewByProject.get(row.project_id) ?? [];
    list.push({
      id: row.id,
      title: row.title,
      status: row.status as NoteEmbedTaskStatus,
      priority: normalizeEmbedPriority(row.priority),
      due: row.due === null ? null : new Date(row.due).toISOString(),
    });
    previewByProject.set(row.project_id, list);
  }

  return projectRows.map((p) => {
    const counts = countsByProject.get(p.id);
    return {
      id: p.id,
      name: p.name,
      status: p.status as ProjectStatus,
      healthStatus: p.health_status as ProjectHealthStatus | null,
      targetOn: p.target_on,
      openTaskCount: counts?.open_n ?? 0,
      doneTaskCount: counts?.done_n ?? 0,
      totalTaskCount: counts?.total_n ?? 0,
      previewTasks: previewByProject.get(p.id) ?? [],
    };
  });
}

async function loadEmbeddedTaskProjectMeta(
  ctx: QueryContext,
  taskIds: readonly string[],
): Promise<ProjectEmbedTaskMeta[]> {
  if (taskIds.length === 0) return [];

  const { rows } = await sql<{
    task_id: string;
    project_id: string;
    project_name: string;
    priority: string | null;
    task_number: number | null;
    github_enabled: boolean | null;
    task_key_prefix: string | null;
  }>`
    SELECT pt.task_id,
           p.id AS project_id,
           p.name AS project_name,
           pt.priority,
           pt.task_number,
           b.github_enabled,
           b.task_key_prefix
      FROM ludy_projects.project_task pt
      JOIN ludy_projects.project p
        ON p.org_id = pt.org_id AND p.id = pt.project_id
      JOIN ludy_kernel.task t
        ON t.org_id = pt.org_id AND t.id = pt.task_id
      LEFT JOIN ludy_projects.github_project_binding b
        ON b.org_id = p.org_id AND b.project_id = p.id
     WHERE pt.org_id = ${ctx.orgId}::uuid
       AND NOT p.is_template
       AND pt.task_id = ANY(${[...taskIds]}::uuid[])`.execute(ctx.trx);

  return rows.map((r) => ({
    taskId: r.task_id,
    projectId: r.project_id,
    projectName: r.project_name,
    priority: normalizeEmbedPriority(r.priority),
    taskKey: r.github_enabled ? formatProjectTaskKey(r.task_key_prefix, r.task_number) : null,
  }));
}

export const projectEmbedsResolve = defineQuery({
  name: 'projects.embeds.resolve',
  input: zNoteEmbedsResolveInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectEmbedsResolveResult> => {
    userOf(ctx.actor);
    const uniqueTaskIds = [...new Set(input.taskIds.map((id) => id.toLowerCase()))];
    const uniqueProjectIds = [...new Set(input.projectIds.map((id) => id.toLowerCase()))];
    if (uniqueTaskIds.length === 0 && uniqueProjectIds.length === 0) {
      return { tasks: [], projects: [] };
    }
    const [tasks, projects] = await Promise.all([
      loadEmbeddedTaskProjectMeta(ctx, uniqueTaskIds),
      loadVisibleEmbeddedProjects(ctx, uniqueProjectIds),
    ]);
    return { tasks, projects };
  },
});

export const projectEmbedQueries = [projectEmbedsResolve];
