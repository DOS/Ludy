// SPDX-License-Identifier: AGPL-3.0-only
// Batched, RLS-safe Task & Project embed resolver for live cards inside notes (#9088, Refs #9087).
// Runs strictly inside caller ctx.trx; degrades cleanly to kernel-only tasks and null projects when Projects is off.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  zNoteEmbedsResolveInput,
  type NoteEmbedTaskStatus,
  type NoteEmbeddedProject,
  type NoteEmbeddedTask,
  type NoteEmbedsResolveOutput,
  type ProjectEmbedTaskMeta,
  type ProjectEmbedsResolveResult,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';

const READERS: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

function userOf(actor: QueryContext['actor']): string {
  if (actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  }
  return actor.userId;
}

interface VisibleKernelTaskRow {
  id: string;
  title: string;
  status: string;
  due: Date | string | null;
  position_title: string | null;
  holder_user_id: string | null;
  holder_agent_id: string | null;
  agent_name: string | null;
  checked_out: boolean;
}

async function loadVisibleKernelTasks(
  ctx: QueryContext,
  taskIds: readonly string[],
): Promise<VisibleKernelTaskRow[]> {
  if (taskIds.length === 0) return [];
  return ctx.trx
    .selectFrom('ludy_kernel.task as t')
    .leftJoin('ludy_kernel.position as pos', (join) =>
      join.onRef('pos.org_id', '=', 't.org_id').onRef('pos.id', '=', 't.assignee_position_id'),
    )
    .leftJoin('ludy_kernel.agent as ag', (join) =>
      join.onRef('ag.org_id', '=', 'pos.org_id').onRef('ag.id', '=', 'pos.holder_agent_id'),
    )
    .select([
      't.id',
      't.title',
      't.status',
      't.due',
      'pos.title as position_title',
      'pos.holder_user_id',
      'pos.holder_agent_id',
      'ag.display_name as agent_name',
      sql<boolean>`(t.checkout_run_id IS NOT NULL AND t.lock_expires_at IS NOT NULL AND t.lock_expires_at > pg_catalog.now())`.as('checked_out'),
    ])
    .where('t.org_id', '=', ctx.orgId)
    .where('t.id', 'in', [...taskIds])
    .execute();
}

async function loadHolderProfileNames(
  trx: QueryContext['trx'],
  userIds: readonly string[],
): Promise<Map<string, string | null>> {
  const map = new Map<string, string | null>();
  if (userIds.length === 0) return map;
  const { rows } = await sql<{ user_id: string; email: string; display_name: string | null }>`
    SELECT user_id, email, display_name
      FROM ludy_kernel.member_profiles(${[...userIds]}::uuid[])`.execute(trx);
  for (const profile of rows) {
    const label = profile.display_name?.trim() || profile.email?.trim() || null;
    map.set(profile.user_id.toLowerCase(), label);
  }
  return map;
}

function resolveAssigneeName(
  row: VisibleKernelTaskRow,
  profileNames: ReadonlyMap<string, string | null>,
): string | null {
  if (row.holder_user_id !== null) {
    return profileNames.get(row.holder_user_id.toLowerCase()) ?? (row.position_title?.trim() || null);
  }
  if (row.holder_agent_id !== null) {
    return row.agent_name?.trim() || row.position_title?.trim() || null;
  }
  return row.position_title?.trim() || null;
}

export const noteEmbedsResolve = defineQuery({
  name: 'notes.embeds.resolve',
  input: zNoteEmbedsResolveInput,
  access: READERS,
  handler: async (ctx, input): Promise<NoteEmbedsResolveOutput> => {
    userOf(ctx.actor);

    const requestedTaskIds = [...new Set(input.taskIds)];
    const requestedProjectIds = [...new Set(input.projectIds)];
    const queryTaskIds = [...new Set(requestedTaskIds.map((id) => id.toLowerCase()))];
    const queryProjectIds = [...new Set(requestedProjectIds.map((id) => id.toLowerCase()))];

    const taskRows = await loadVisibleKernelTasks(ctx, queryTaskIds);
    const holderUserIds = [
      ...new Set(taskRows.map((r) => r.holder_user_id).filter((id): id is string => id !== null)),
    ];
    const visibleTaskIds = taskRows.map((r) => r.id);

    const [profileNames, projectsLookup] = await Promise.all([
      loadHolderProfileNames(ctx.trx, holderUserIds),
      visibleTaskIds.length > 0 || queryProjectIds.length > 0
        ? ctx.query<ProjectEmbedsResolveResult>('projects.embeds.resolve', {
            taskIds: visibleTaskIds,
            projectIds: queryProjectIds,
          })
        : Promise.resolve(null),
    ]);

    const taskRowById = new Map(taskRows.map((r) => [r.id.toLowerCase(), r]));
    const projectTaskMetaById = new Map<string, ProjectEmbedTaskMeta>();
    const projectById = new Map<string, NoteEmbeddedProject>();
    if (projectsLookup && projectsLookup.status === 'ok') {
      for (const meta of projectsLookup.value.tasks) {
        projectTaskMetaById.set(meta.taskId.toLowerCase(), meta);
      }
      for (const project of projectsLookup.value.projects) {
        projectById.set(project.id.toLowerCase(), project);
      }
    }

    const roleAllowsStatusEdit = ctx.role !== null && ctx.role !== 'viewer';
    const tasks: Record<string, NoteEmbeddedTask | null> = {};
    for (const requestedId of requestedTaskIds) {
      const row = taskRowById.get(requestedId.toLowerCase());
      if (!row) {
        tasks[requestedId] = null;
        continue;
      }
      const meta = projectTaskMetaById.get(row.id.toLowerCase());
      tasks[requestedId] = {
        id: row.id,
        title: row.title,
        status: row.status as NoteEmbedTaskStatus,
        due: row.due === null ? null : new Date(row.due).toISOString(),
        priority: meta?.priority ?? null,
        taskKey: meta?.taskKey ?? null,
        assigneeName: resolveAssigneeName(row, profileNames),
        projectId: meta?.projectId ?? null,
        projectName: meta?.projectName ?? null,
        canEditStatus: roleAllowsStatusEdit && !row.checked_out,
      };
    }

    const projects: Record<string, NoteEmbeddedProject | null> = {};
    for (const requestedId of requestedProjectIds) {
      projects[requestedId] = projectById.get(requestedId.toLowerCase()) ?? null;
    }

    return { tasks, projects };
  },
});

export const noteEmbedQueries = [noteEmbedsResolve];
