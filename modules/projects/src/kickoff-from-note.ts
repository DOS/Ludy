// SPDX-License-Identifier: AGPL-3.0-only
// Atomic project kickoff from a note (#9089, Refs #9087, ADR-0048, ADR-0049, ADR-0037).
// Creates the project, owner membership, milestones, kernel + project tasks, and best-effort note link
// inside a single Runtime.execute() transaction, masking private note IDs in org-visible audit metadata.
import {
  auditValue,
  spreadKeys,
  zProjectKickoffConfirmInput,
  type ProjectKickoffConfirmResult,
  type ProjectKickoffFromNoteStatus,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { allocateProjectTaskNumbers } from './github.ts';
import { projectsManifest } from './manifest.ts';
import { WRITERS, assertCanSetPrivateVisibility, descriptionOf, userOf } from './shared.ts';
import { checkProjectsVyAccess, loadReadableNote } from './tasks-from-note.ts';
import { z } from 'zod';

const ALL_MEMBERS = ['owner', 'admin', 'member', 'viewer'] as const;
const PROJECT = projectsManifest.tables.ludy_projects.project;

export const kickoffFromNoteStatus = defineQuery({
  name: 'projects.kickoff_from_note.status',
  input: z.strictObject({}),
  access: ALL_MEMBERS,
  handler: (ctx): Promise<ProjectKickoffFromNoteStatus> => checkProjectsVyAccess(ctx, { requireNotes: true }),
});

export const kickoffFromNoteConfirm = defineCommand({
  name: 'projects.kickoff_from_note.confirm',
  input: zProjectKickoffConfirmInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  // Calls kernel.task.create / kernel.task.create_from_note and notes.link.add via ctx.run / ctx.tryRun, so omits `writes`.
  // Omits `target` and logs `{ sourceNote: 'private' }` on projects.kickoff_from_note.confirm when the note is private
  // (never exposing note title/body/secrets or confirm-level noteId); when `source === 'ai'`, nested kernel.task.create_from_note
  // still records `{ taskId, noteId }` per ADR-0037 §3 (matching projects.tasks_from_note.confirm).
  handler: async (ctx, input): Promise<ProjectKickoffConfirmResult> => {
    const userId = userOf(ctx.actor);
    if (ctx.role === null || ctx.role === 'viewer') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên có quyền ghi mới thực hiện được việc này');
    }

    const visibility = input.visibility ?? 'org';
    assertCanSetPrivateVisibility(ctx, userId, userId, visibility);

    const note = await loadReadableNote(ctx, input.noteId);

    const seenMilestoneNames = new Set<string>();
    const milestoneTempIds = new Set<string>();
    for (const ms of input.milestones) {
      const trimmedTempId = ms.tempId.trim();
      if (!trimmedTempId || milestoneTempIds.has(trimmedTempId)) {
        throw new DomainError('VALIDATION', 422, 'Mã định danh cột mốc tạm thời bị trùng hoặc không hợp lệ');
      }
      milestoneTempIds.add(trimmedTempId);
      const nameKey = ms.name.trim().normalize('NFC').toLowerCase();
      if (!nameKey || seenMilestoneNames.has(nameKey)) {
        throw new DomainError('VALIDATION', 422, 'Tên cột mốc không được trùng lặp trong cùng dự án');
      }
      seenMilestoneNames.add(nameKey);
    }
    for (const task of input.tasks) {
      if (task.milestoneTempId !== undefined && task.milestoneTempId !== null) {
        if (!milestoneTempIds.has(task.milestoneTempId.trim())) {
          throw new DomainError('VALIDATION', 422, 'Công việc gắn vào cột mốc không tồn tại trong danh sách');
        }
      }
    }

    // Create kernel tasks before inserting project/project_task so position -> project lock ordering stays uniform.
    const createdTaskIds: string[] = [];
    for (const task of input.tasks) {
      if (input.source === 'ai') {
        const { taskId } = await ctx.run<{ taskId: string }>('kernel.task.create_from_note', {
          noteId: input.noteId,
          title: task.title,
          positionId: null,
          due: task.due ?? null,
        });
        createdTaskIds.push(taskId);
      } else {
        const { taskId } = await ctx.run<{ taskId: string }>('kernel.task.create', {
          title: task.title,
          assigneePositionId: null,
          ...(task.due ? { due: task.due } : {}),
        });
        createdTaskIds.push(taskId);
      }
    }

    const projectDescription = descriptionOf(input.description);
    const createdProject = await ctx.trx
      .insertInto('ludy_projects.project')
      .values({
        org_id: ctx.orgId,
        name: input.name,
        description: projectDescription,
        owner_user_id: userId,
        status: 'active',
        visibility,
        is_template: false,
        template_tasks: '[]',
        target_on: input.targetOn ?? null,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    // Insert creator membership before notes.link.add so caller RLS can resolve private project targets.
    await ctx.trx
      .insertInto('ludy_projects.project_member')
      .values({
        org_id: ctx.orgId,
        project_id: createdProject.id,
        user_id: userId,
        created_at: ctx.now,
      })
      .execute();

    const milestoneIdByTempId = new Map<string, string>();
    if (input.milestones.length > 0) {
      const milestoneKeys = spreadKeys(input.milestones.length);
      const insertedMilestones = await ctx.trx
        .insertInto('ludy_projects.project_milestone')
        .values(
          input.milestones.map((ms, i) => ({
            org_id: ctx.orgId,
            project_id: createdProject.id,
            name: ms.name.trim().normalize('NFC'),
            description: null,
            target_on: ms.targetOn ?? null,
            status: 'open',
            sort_key: milestoneKeys[i]!,
            created_by: userId,
            created_at: ctx.now,
            updated_at: ctx.now,
          })),
        )
        .returning('id')
        .execute();
      input.milestones.forEach((ms, i) => {
        const row = insertedMilestones[i];
        if (row) milestoneIdByTempId.set(ms.tempId.trim(), row.id);
      });
    }

    if (createdTaskIds.length > 0) {
      const taskNumbers = await allocateProjectTaskNumbers(
        ctx.trx,
        ctx.orgId,
        createdProject.id,
        createdTaskIds.length,
        ctx.now,
      );
      const taskKeys = spreadKeys(createdTaskIds.length);
      await ctx.trx
        .insertInto('ludy_projects.project_task')
        .values(
          createdTaskIds.map((taskId, i) => {
            const taskInput = input.tasks[i]!;
            const milestoneId =
              taskInput.milestoneTempId !== undefined && taskInput.milestoneTempId !== null
                ? (milestoneIdByTempId.get(taskInput.milestoneTempId.trim()) ?? null)
                : null;
            return {
              org_id: ctx.orgId,
              project_id: createdProject.id,
              task_id: taskId,
              milestone_id: milestoneId,
              priority: taskInput.priority ?? 'none',
              column_id: null,
              task_number: taskNumbers[i] ?? null,
              sort_key: taskKeys[i] ?? null,
              added_by: userId,
              created_at: ctx.now,
            };
          }),
        )
        .execute();
    }

    let linkedNote = false;
    if (input.linkSourceNote && note.mine && note.deletedAt === null) {
      const linked = await ctx.tryRun(
        'notes.link.add',
        { noteId: input.noteId, targetType: 'projects.project', targetId: createdProject.id },
        {
          recover: (r) =>
            r.code === 'NOTE_AUTHOR_ONLY' || r.code === 'NOTE_LINK_LIMIT' || r.code === 'NOTE_LINK_EXISTS',
        },
      );
      linkedNote = linked.status === 'ok';
    }

    ctx.audit({
      projectId: createdProject.id,
      name: auditValue(PROJECT, 'name', input.name),
      source: input.source,
      visibility,
      milestoneCount: input.milestones.length,
      taskCount: createdTaskIds.length,
      linkedNote,
      ...(note.visibility === 'private' ? { sourceNote: 'private' as const } : { noteId: input.noteId }),
    });

    await ctx.emit('projects.project.created', { projectId: createdProject.id, ownerUserId: userId });
    for (const taskId of createdTaskIds) {
      await ctx.emit('projects.task.created', { projectId: createdProject.id, taskId, via: 'notes.note' });
    }
    await ctx.activity('projects.project', createdProject.id, 'projects.project.created', 'Tạo dự án từ ghi chú');

    return {
      projectId: createdProject.id,
      projectName: input.name,
      milestoneCount: input.milestones.length,
      taskCount: createdTaskIds.length,
      linkedNote,
    };
  },
});
