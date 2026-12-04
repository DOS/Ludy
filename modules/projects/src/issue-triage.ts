// SPDX-License-Identifier: AGPL-3.0-only
// Read-only context loader for Vy's metered issue triage & duplicate suggestions (#6341, ADR-0064).
// Enforces human-only WRITERS access, caller RLS (project_visibility + le_scope), and bounded candidate sets
// (at most 30 open non-done/non-cancelled tasks + up to 50 project labels), never reading notes, attachments bytes, capacity, or time rates.
import { DomainError, defineQuery } from '@ludy/kernel-runtime';
import {
  formatProjectTaskKey,
  PROJECT_ISSUE_TRIAGE_LABELS_MAX,
  PROJECT_ISSUE_TRIAGE_SUGGEST_SOURCE_ISSUE,
  PROJECT_ISSUE_TRIAGE_TASKS_MAX,
  PROJECT_TASK_TITLE_MAX,
  validProjectIssueTriageSuggestInput,
  zProjectIssueTriageSuggestFields,
  type ProjectIssueTriageDuplicate,
  type ProjectLabelColorToken,
  type ProjectLabelSummary,
} from '@ludy/kernel-contract';
import { loadProjectsAiMeta } from './roadmap.ts';
import { WRITERS, assertNotArchived, loadProject, taskNotFound, userOf } from './shared.ts';

const SOURCE_DESCRIPTION_MAX = 1200;

function trimTo(value: string, max: number): string {
  const s = value.trim();
  return s.length <= max ? s : s.slice(0, max);
}

export interface ProjectIssueTriageSuggestSource {
  projectId: string;
  projectName: string;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
  issue: {
    source: 'task' | 'draft';
    taskId?: string;
    title: string;
    description: string | null;
    tainted: boolean;
  };
  labels: ProjectLabelSummary[];
  candidateTasks: ProjectIssueTriageDuplicate[];
}

export const projectIssueTriageSuggestSource = defineQuery({
  name: 'projects.issue.triage_suggest_source',
  input: zProjectIssueTriageSuggestFields.refine(
    validProjectIssueTriageSuggestInput,
    PROJECT_ISSUE_TRIAGE_SUGGEST_SOURCE_ISSUE,
  ),
  access: WRITERS,
  async handler(ctx, input): Promise<ProjectIssueTriageSuggestSource> {
    userOf(ctx.actor);
    if (!ctx.role || !WRITERS.includes(ctx.role)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên viết mới dùng được gợi ý phân loại của Vy');
    }

    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertNotArchived(project);

    let issue: ProjectIssueTriageSuggestSource['issue'];
    if (input.taskId) {
      const taskRow = await ctx.trx
        .selectFrom('ludy_projects.project_task as pt')
        .innerJoin('ludy_kernel.task as t', (join) =>
          join.onRef('t.id', '=', 'pt.task_id').onRef('t.org_id', '=', 'pt.org_id'),
        )
        .select(['t.id as task_id', 't.title', 't.description', 't.tainted'])
        .where('pt.org_id', '=', ctx.orgId)
        .where('pt.project_id', '=', project.id)
        .where('pt.task_id', '=', input.taskId)
        .where('t.org_id', '=', ctx.orgId)
        .executeTakeFirst();

      if (!taskRow) throw taskNotFound();

      issue = {
        source: 'task',
        taskId: taskRow.task_id,
        title: trimTo(taskRow.title, PROJECT_TASK_TITLE_MAX),
        description: taskRow.description ? trimTo(taskRow.description, SOURCE_DESCRIPTION_MAX) : null,
        tainted: taskRow.tainted,
      };
    } else {
      issue = {
        source: 'draft',
        title: trimTo(input.title!, PROJECT_TASK_TITLE_MAX),
        description: input.description ? trimTo(input.description, SOURCE_DESCRIPTION_MAX) : null,
        tainted: false,
      };
    }

    const binding = await ctx.trx
      .selectFrom('ludy_projects.github_project_binding')
      .select(['github_enabled', 'task_key_prefix'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .executeTakeFirst();
    const taskKeyPrefix = binding?.github_enabled ? (binding.task_key_prefix ?? null) : null;

    let candidateQuery = ctx.trx
      .selectFrom('ludy_projects.project_task as pt')
      .innerJoin('ludy_kernel.task as t', (join) =>
        join.onRef('t.id', '=', 'pt.task_id').onRef('t.org_id', '=', 'pt.org_id'),
      )
      .select(['pt.task_id', 'pt.task_number', 't.title', 't.status', 't.tainted'])
      .where('pt.org_id', '=', ctx.orgId)
      .where('pt.project_id', '=', project.id)
      .where('t.org_id', '=', ctx.orgId)
      .where('t.status', 'not in', ['done', 'cancelled']);

    if (input.taskId) {
      candidateQuery = candidateQuery.where('pt.task_id', '!=', input.taskId);
    }

    const candidateRows = await candidateQuery
      .orderBy('t.updated_at', 'desc')
      .orderBy('pt.task_id', 'asc')
      .limit(PROJECT_ISSUE_TRIAGE_TASKS_MAX)
      .execute();

    const labelRows = await ctx.trx
      .selectFrom('ludy_projects.project_label')
      .select(['id', 'name', 'color_token'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .orderBy('name', 'asc')
      .orderBy('id', 'asc')
      .limit(PROJECT_ISSUE_TRIAGE_LABELS_MAX)
      .execute();

    const aiMeta = await loadProjectsAiMeta(ctx.trx, ctx.orgId);

    return {
      projectId: project.id,
      projectName: project.name,
      aiStopped: aiMeta.aiStopped,
      aiBudgetSpent: aiMeta.aiBudgetSpent,
      issue,
      labels: labelRows.map((row) => ({
        id: row.id,
        name: row.name,
        colorToken: row.color_token as ProjectLabelColorToken,
      })),
      candidateTasks: candidateRows.map((row) => ({
        taskId: row.task_id,
        taskKey: taskKeyPrefix && row.task_number !== null ? formatProjectTaskKey(taskKeyPrefix, row.task_number) : null,
        title: row.title,
        status: row.status as ProjectIssueTriageDuplicate['status'],
        tainted: row.tainted,
      })),
    };
  },
});
