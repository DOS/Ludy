// SPDX-License-Identifier: AGPL-3.0-only
// Wave 36D Slice 2 (#11627): Read-only RLS-scoped context query for Voice-to-Task capture.
// Loads caller-scoped writable non-archived projects (ludy_projects), caller's personal to-do lists
// via ctx.query('notes.todo_list.list', {}) when notes is installed & enabled (zero cross-schema SQL),
// and @Vy access/kill-switch/budget flags. Viewers receive empty writable target lists and aiAllowed=false.
import {
  PROJECT_VOICE_CAPTURE_CANDIDATES_MAX,
  zProjectVoiceCaptureContextInput,
  type ProjectVoiceCaptureCandidate,
  type TodoListsResponse,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext, type QueryDef } from '@ludy/kernel-runtime';
import { READERS, userOf } from './shared.ts';
import { checkProjectsVyAccess } from './tasks-from-note.ts';

export interface ProjectVoiceCaptureContextSource {
  notesEnabled: boolean;
  canCreateTodo: boolean;
  canCreateProjectTask: boolean;
  projects: ProjectVoiceCaptureCandidate[];
  lists: ProjectVoiceCaptureCandidate[];
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

async function loadPersonalTodoLists(
  ctx: QueryContext,
): Promise<{ notesEnabled: boolean; lists: ProjectVoiceCaptureCandidate[] }> {
  if (!ctx.installed('notes')) {
    return { notesEnabled: false, lists: [] };
  }
  if (ctx.appEnabled && !(await ctx.appEnabled('notes'))) {
    return { notesEnabled: false, lists: [] };
  }
  try {
    const answer = await ctx.query<TodoListsResponse>('notes.todo_list.list', {});
    if (answer.status === 'not_installed') {
      return { notesEnabled: false, lists: [] };
    }
    const lists = answer.value.lists
      .slice(0, PROJECT_VOICE_CAPTURE_CANDIDATES_MAX)
      .map((item) => ({ id: item.id, name: item.name }));
    return { notesEnabled: true, lists };
  } catch (error: unknown) {
    if (error instanceof DomainError && error.code === 'MODULE_OFF') {
      return { notesEnabled: false, lists: [] };
    }
    throw error;
  }
}

const projectVoiceCaptureContext = defineQuery({
  name: 'projects.voice_capture.context',
  input: zProjectVoiceCaptureContextInput,
  access: READERS,
  handler: async (ctx): Promise<ProjectVoiceCaptureContextSource> => {
    userOf(ctx.actor);
    const canWrite = ctx.role !== null && ctx.role !== 'viewer';

    if (!canWrite) {
      return {
        notesEnabled: false,
        canCreateTodo: false,
        canCreateProjectTask: false,
        projects: [],
        lists: [],
        aiAllowed: false,
        aiStopped: false,
        aiBudgetSpent: false,
      };
    }

    const [projectRows, todoListResult, vyStatus] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_projects.project')
        .select(['id', 'name'])
        .where('org_id', '=', ctx.orgId)
        .where('is_template', '=', false)
        .where('status', '!=', 'archived')
        .orderBy('updated_at', 'desc')
        .orderBy('id', 'asc')
        .limit(PROJECT_VOICE_CAPTURE_CANDIDATES_MAX)
        .execute(),
      loadPersonalTodoLists(ctx),
      checkProjectsVyAccess(ctx, { requireNotes: false }),
    ]);

    const projects: ProjectVoiceCaptureCandidate[] = projectRows.map((row) => ({
      id: row.id,
      name: row.name,
    }));

    return {
      notesEnabled: todoListResult.notesEnabled,
      canCreateTodo: todoListResult.notesEnabled,
      canCreateProjectTask: true,
      projects,
      lists: todoListResult.lists,
      aiAllowed: vyStatus.reason !== 'forbidden',
      aiStopped: vyStatus.reason === 'paused',
      aiBudgetSpent: vyStatus.reason === 'budget',
    };
  },
});

export const projectVoiceCaptureQueries = [
  projectVoiceCaptureContext,
] as unknown as QueryDef<unknown, unknown>[];
