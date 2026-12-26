// SPDX-License-Identifier: AGPL-3.0-only
// Zero-Friction Project Migration Importer (#11625): atomic batch import of Trello JSON, Asana JSON/CSV,
// and generic CSV/TSV/Excel/pasted tasks into a new or existing Ludy Project.
// Security invariants:
// - Human browser users (owner, admin, member) only; refuses viewer, MCP, extension, bot, agent, memberVy, briefing.
// - Calls kernel.task.create_from_import via ctx.run (unconditionally tainted = true), omitting `writes`.
// - Locks referenced ludy_kernel.position rows in canonical ORDER BY id ASC FOR UPDATE before task creation
//   and before locking ludy_projects.project (uniform position -> project lock DAG).
// - Zero-PII audit rows: records only projectId, format, booleans, and aggregate counts (never titles/emails/names).
import { sql } from 'kysely';
import {
  DEFAULT_TIME_ZONE,
  PROJECT_COLUMNS_MAX,
  PROJECT_IMPORT_LABEL_NAME_MAX,
  PROJECT_LABELS_MAX,
  PROJECT_TASK_LABELS_MAX,
  REBALANCE_AT,
  defaultColumnColorForStatus,
  keyBetween,
  projectImportTitleKey,
  spreadKeys,
  todoDueInstant,
  zProjectImportInput,
  zProjectImportSeatsInput,
  type ProjectColumn,
  type ProjectColumnColor,
  type ProjectImportColumnInput,
  type ProjectImportResult,
  type ProjectImportSeatOption,
  type ProjectImportSeatsResult,
  type ProjectImportStatus,
  type ProjectLabelColorToken,
  type ProjectTaskPriority,
  type TaskChecklistStep,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { loadProjectColumns, resolveTaskColumnId } from './columns.ts';
import { allocateProjectTaskNumbers } from './github.ts';
import {
  WRITERS,
  assertCanSetPrivateVisibility,
  assertNotArchived,
  canManageProject,
  descriptionOf,
  loadProject,
  memberProfilesMap,
} from './shared.ts';

function requireHumanBrowserUser(ctx: QueryContext): string {
  if (
    ctx.actor.type !== 'user' ||
    ctx.actor.mcp !== undefined ||
    ctx.actor.extension !== undefined ||
    ctx.actor.bot !== undefined ||
    ctx.agent !== null ||
    ctx.memberVy !== null ||
    Boolean(ctx.memberBriefing)
  ) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng trên trình duyệt mới nhập dữ liệu dự án được');
  }
  return ctx.actor.userId;
}

interface EligibleSeatLookup {
  seats: ProjectImportSeatOption[];
  positionById: Map<string, ProjectImportSeatOption>;
  firstSeatByUserId: Map<string, ProjectImportSeatOption>;
  byEmail: Map<string, ProjectImportSeatOption>;
  byName: Map<string, Set<string>>;
}

async function loadEligibleImportSeats(
  ctx: QueryContext,
  privateProjectId: string | null,
): Promise<EligibleSeatLookup> {
  const memberRows = await ctx.trx
    .selectFrom('ludy_kernel.tenant_member')
    .select(['user_id', 'role'])
    .where('org_id', '=', ctx.orgId)
    .where('role', 'in', ['owner', 'admin', 'member'])
    .execute();

  let eligibleUserIds = memberRows.map((m) => m.user_id);
  if (privateProjectId !== null && eligibleUserIds.length > 0) {
    const projectMembers = await ctx.trx
      .selectFrom('ludy_projects.project_member')
      .select('user_id')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', privateProjectId)
      .execute();
    const projectMemberSet = new Set(projectMembers.map((pm) => pm.user_id));
    const managerSet = new Set(
      memberRows.filter((m) => m.role === 'owner' || m.role === 'admin').map((m) => m.user_id),
    );
    eligibleUserIds = eligibleUserIds.filter((uid) => projectMemberSet.has(uid) || managerSet.has(uid));
  }

  const positionById = new Map<string, ProjectImportSeatOption>();
  const firstSeatByUserId = new Map<string, ProjectImportSeatOption>();
  const byEmail = new Map<string, ProjectImportSeatOption>();
  const byName = new Map<string, Set<string>>();
  if (eligibleUserIds.length === 0) {
    return { seats: [], positionById, firstSeatByUserId, byEmail, byName };
  }

  const positions = await ctx.trx
    .selectFrom('ludy_kernel.position')
    .select(['id', 'title', 'holder_user_id'])
    .where('org_id', '=', ctx.orgId)
    .where('status', '=', 'active')
    .where('holder_agent_id', 'is', null)
    .where('holder_user_id', 'in', eligibleUserIds)
    .orderBy('title', 'asc')
    .orderBy('id', 'asc')
    .execute();

  const holderIds = positions.map((p) => p.holder_user_id).filter((id): id is string => id !== null);
  const profiles = await memberProfilesMap(ctx.trx, holderIds);

  const seats: ProjectImportSeatOption[] = positions.map((p) => {
    const uid = p.holder_user_id!;
    const prof = profiles.get(uid);
    const option: ProjectImportSeatOption = {
      positionId: p.id,
      positionTitle: p.title,
      userId: uid,
      displayName: prof?.displayName ?? null,
      email: prof?.email ?? null,
    };
    positionById.set(p.id, option);
    if (!firstSeatByUserId.has(uid)) {
      firstSeatByUserId.set(uid, option);
    }
    return option;
  });

  for (const [uid, seat] of firstSeatByUserId) {
    if (seat.email) {
      const emailKey = seat.email.trim().toLowerCase();
      if (emailKey && !byEmail.has(emailKey)) byEmail.set(emailKey, seat);
    }
    if (seat.displayName) {
      // Exact NFC case-insensitive match preserves Vietnamese diacritics so distinct names never collide.
      const nameKey = projectImportTitleKey(seat.displayName);
      if (nameKey) {
        const set = byName.get(nameKey) ?? new Set<string>();
        set.add(uid);
        byName.set(nameKey, set);
      }
    }
  }

  return { seats, positionById, firstSeatByUserId, byEmail, byName };
}

function resolveSeatFromHint(
  lookup: EligibleSeatLookup,
  rawHint: string | null | undefined,
): ProjectImportSeatOption | null {
  if (!rawHint) return null;
  const trimmed = rawHint.trim();
  if (!trimmed) return null;
  const emailHit = lookup.byEmail.get(trimmed.toLowerCase());
  if (emailHit) return emailHit;
  const nameKey = projectImportTitleKey(trimmed);
  if (!nameKey) return null;
  const users = lookup.byName.get(nameKey);
  if (users && users.size === 1) {
    const uid = [...users][0] as string;
    return lookup.firstSeatByUserId.get(uid) ?? null;
  }
  return null;
}

function normalizeColumnSpecsForNewBoard(
  rawColumns: readonly ProjectImportColumnInput[],
  language: 'vi' | 'en',
): Array<{ name: string; taskStatus: ProjectImportStatus; color: ProjectColumnColor }> {
  const deduped: Array<{ name: string; taskStatus: ProjectImportStatus; color: ProjectColumnColor }> = [];
  const seenNames = new Set<string>();
  for (const col of rawColumns) {
    const name = col.name.trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (seenNames.has(key)) continue;
    seenNames.add(key);
    deduped.push({
      name,
      taskStatus: col.taskStatus,
      color: col.color ?? defaultColumnColorForStatus(col.taskStatus),
    });
    if (deduped.length >= PROJECT_COLUMNS_MAX) break;
  }
  if (deduped.length === 0) return [];

  // Preserve Ludy's custom board column invariant (at least one 'todo' and one 'done' column).
  const uniqueFallbackName = (base: string): string => {
    if (!seenNames.has(base.toLowerCase())) return base;
    for (let n = 2; n <= 20; n += 1) {
      const candidate = `${base} ${n}`;
      if (!seenNames.has(candidate.toLowerCase())) return candidate;
    }
    return `${base} ${deduped.length + 1}`;
  };

  if (!deduped.some((c) => c.taskStatus === 'todo')) {
    const baseName = language === 'en' ? 'To do' : 'Cần làm';
    if (deduped.length < PROJECT_COLUMNS_MAX) {
      const name = uniqueFallbackName(baseName);
      deduped.unshift({ name, taskStatus: 'todo', color: 'neutral' });
      seenNames.add(name.toLowerCase());
    } else {
      const idx = deduped.findIndex((c) => c.taskStatus !== 'done');
      const target = idx >= 0 ? deduped[idx]! : deduped[0]!;
      target.taskStatus = 'todo';
      target.color = 'neutral';
    }
  }
  if (!deduped.some((c) => c.taskStatus === 'done')) {
    const baseName = language === 'en' ? 'Done' : 'Xong';
    if (deduped.length < PROJECT_COLUMNS_MAX) {
      const name = uniqueFallbackName(baseName);
      deduped.push({ name, taskStatus: 'done', color: 'success' });
      seenNames.add(name.toLowerCase());
    } else {
      let targetIdx = -1;
      for (let i = deduped.length - 1; i >= 0; i -= 1) {
        if (deduped[i]!.taskStatus !== 'todo') {
          targetIdx = i;
          break;
        }
      }
      if (targetIdx < 0) {
        // All 12 columns are currently 'todo'; convert the last column to 'done' while keeping the first 11 as 'todo'.
        targetIdx = deduped.length - 1;
      }
      if (targetIdx >= 0) {
        deduped[targetIdx]!.taskStatus = 'done';
        deduped[targetIdx]!.color = 'success';
      }
    }
  }

  return deduped;
}

export const projectImportSeats = defineQuery({
  name: 'projects.import.seats',
  input: zProjectImportSeatsInput,
  access: WRITERS,
  handler: async (ctx, input): Promise<ProjectImportSeatsResult> => {
    requireHumanBrowserUser(ctx);
    let privateProjectId: string | null = null;
    if (input.projectId !== undefined) {
      const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
      assertNotArchived(project);
      if (project.visibility === 'private') {
        privateProjectId = project.id;
      }
    }
    const { seats } = await loadEligibleImportSeats(ctx, privateProjectId);
    return { seats };
  },
});

interface PlannedImportTask {
  rowNo: number;
  title: string;
  description: string | null;
  status: ProjectImportStatus;
  columnName: string | null;
  dueIso: string | null;
  priority: ProjectTaskPriority;
  labels: string[];
  assigneePositionId: string | null;
  assigneeUserId: string | null;
  assigneeWasFallback: boolean;
  checklist: TaskChecklistStep[];
}

export const projectImport = defineCommand({
  name: 'projects.project.import',
  input: zProjectImportInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  // Calls kernel.task.create_from_import via ctx.run inside the same transaction, so omits `writes`.
  handler: async (ctx, input): Promise<ProjectImportResult> => {
    const userId = requireHumanBrowserUser(ctx);
    const tz = input.timeZone ?? DEFAULT_TIME_ZONE;
    const isExisting = input.targetProjectId !== undefined;

    // 1. Pre-check target project or new-project visibility WITHOUT locking ludy_projects.project yet,
    // so position locks always precede project locks (uniform position -> project lock order).
    let previewPrivateProjectId: string | null = null;
    if (isExisting) {
      const preview = await loadProject(ctx.trx, ctx.orgId, input.targetProjectId!, false);
      assertNotArchived(preview);
      if (preview.visibility === 'private') {
        previewPrivateProjectId = preview.id;
      }
    } else {
      assertCanSetPrivateVisibility(ctx, userId, userId, input.visibility);
    }

    // 2. Load eligible active non-viewer org seats for best-effort assignment.
    const seatLookup = await loadEligibleImportSeats(ctx, previewPrivateProjectId);

    // 3. Load existing non-cancelled task titles when appending with skipDuplicates = true.
    // Serialize concurrent imports targeting the same existing project with a per-project transaction
    // advisory lock (independent lock namespace from row locks, preserving the position -> project lock DAG).
    const seenTitleKeys = new Set<string>();
    if (isExisting) {
      await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`projects.project.import:${ctx.orgId}:${input.targetProjectId!}`}, 0))`.execute(
        ctx.trx,
      );
    }
    if (isExisting && input.skipDuplicates) {
      const existingRows = await ctx.trx
        .selectFrom('ludy_projects.project_task as pt')
        .innerJoin('ludy_kernel.task as t', (join) =>
          join.onRef('t.org_id', '=', 'pt.org_id').onRef('t.id', '=', 'pt.task_id'),
        )
        .select('t.title')
        .where('pt.org_id', '=', ctx.orgId)
        .where('pt.project_id', '=', input.targetProjectId!)
        .where('t.status', '<>', 'cancelled')
        .execute();
      for (const row of existingRows) {
        seenTitleKeys.add(projectImportTitleKey(row.title));
      }
    }

    // 4. Plan tasks, dedupe titles, convert due dates, and resolve best-effort seats.
    const plannedTasks: PlannedImportTask[] = [];
    const rejectedRows: Array<{ rowNo: number; title: string; reasonCode: 'DUPLICATE_TITLE' | 'INVALID_DUE_DATE' }> = [];
    let skippedDuplicates = 0;

    for (const rawTask of input.tasks) {
      const title = rawTask.title.trim();

      let dueIso: string | null = null;
      if (rawTask.dueOn !== undefined && rawTask.dueOn !== null) {
        const dt = todoDueInstant(rawTask.dueOn, '23:59', tz);
        if (Number.isNaN(dt.getTime())) {
          rejectedRows.push({ rowNo: rawTask.rowNo, title, reasonCode: 'INVALID_DUE_DATE' });
          continue;
        }
        dueIso = dt.toISOString();
      }

      const titleKey = projectImportTitleKey(title);
      if (input.skipDuplicates && seenTitleKeys.has(titleKey)) {
        skippedDuplicates += 1;
        rejectedRows.push({ rowNo: rawTask.rowNo, title, reasonCode: 'DUPLICATE_TITLE' });
        continue;
      }
      seenTitleKeys.add(titleKey);

      let assigneePositionId: string | null = null;
      let assigneeUserId: string | null = null;
      let assigneeWasFallback = false;

      if (rawTask.assigneePositionId !== undefined && rawTask.assigneePositionId !== null) {
        const directSeat = seatLookup.positionById.get(rawTask.assigneePositionId);
        if (directSeat) {
          assigneePositionId = directSeat.positionId;
          assigneeUserId = directSeat.userId;
        } else {
          assigneeWasFallback = true;
        }
      } else if (rawTask.assigneeHint && rawTask.assigneeHint.trim().length > 0) {
        const matchedSeat = resolveSeatFromHint(seatLookup, rawTask.assigneeHint);
        if (matchedSeat) {
          assigneePositionId = matchedSeat.positionId;
          assigneeUserId = matchedSeat.userId;
        } else {
          assigneeWasFallback = true;
        }
      }

      const rawDesc = rawTask.description?.trim() ?? '';
      plannedTasks.push({
        rowNo: rawTask.rowNo,
        title,
        description: rawDesc.length > 0 ? rawDesc : null,
        status: rawTask.status,
        columnName: rawTask.columnName?.trim() || null,
        dueIso,
        priority: rawTask.priority,
        labels: rawTask.labels,
        assigneePositionId,
        assigneeUserId,
        assigneeWasFallback,
        checklist: rawTask.checklist,
      });
    }

    // 5. Lock all referenced ludy_kernel.position rows in canonical ORDER BY id ASC FOR UPDATE
    // BEFORE creating kernel tasks (prevents deadlocks with concurrent org-chart/task mutations).
    const referencedPositionIds = [
      ...new Set(
        plannedTasks
          .map((t) => t.assigneePositionId)
          .filter((id): id is string => id !== null),
      ),
    ].sort();

    if (referencedPositionIds.length > 0) {
      const { rows: lockedPositions } = await sql<{ id: string; status: string; holder_user_id: string | null; holder_agent_id: string | null }>`
        SELECT id, status, holder_user_id, holder_agent_id
          FROM ludy_kernel.position
         WHERE org_id = ${ctx.orgId}::uuid
           AND id = ANY(${referencedPositionIds}::uuid[])
         ORDER BY id ASC
           FOR UPDATE`.execute(ctx.trx);
      const validLockedSet = new Set(
        lockedPositions
          .filter((p) => {
            const expected = seatLookup.positionById.get(p.id);
            return (
              expected !== undefined &&
              p.status === 'active' &&
              p.holder_agent_id === null &&
              p.holder_user_id === expected.userId
            );
          })
          .map((p) => p.id),
      );
      for (const task of plannedTasks) {
        if (task.assigneePositionId !== null && !validLockedSet.has(task.assigneePositionId)) {
          task.assigneePositionId = null;
          task.assigneeUserId = null;
          task.assigneeWasFallback = true;
        }
      }
    }

    // 6. Create tainted kernel tasks via internal-only kernel.task.create_from_import.
    const createdTaskIds: string[] = [];
    let assignedTasks = 0;
    let unassignedFallbackTasks = 0;
    let checklistSteps = 0;

    for (const task of plannedTasks) {
      const { taskId } = await ctx.run<{ taskId: string }>('kernel.task.create_from_import', {
        title: task.title,
        description: task.description,
        assigneePositionId: task.assigneePositionId,
        due: task.dueIso,
        checklist: task.checklist,
        status: task.status,
      });
      createdTaskIds.push(taskId);
      if (task.assigneePositionId !== null) assignedTasks += 1;
      else if (task.assigneeWasFallback) unassignedFallbackTasks += 1;
      checklistSteps += task.checklist.length;
    }

    // 7. Create or lock the target ludy_projects.project row (strictly after position locks and task creation).
    let projectId: string;
    let createdProject = false;
    let createdColumns = 0;
    let projectColumns: ProjectColumn[] = [];

    if (!isExisting) {
      const projectDescription = descriptionOf(input.projectDescription);
      const created = await ctx.trx
        .insertInto('ludy_projects.project')
        .values({
          org_id: ctx.orgId,
          name: input.projectName!.trim(),
          description: projectDescription,
          owner_user_id: userId,
          status: 'active',
          visibility: input.visibility,
          is_template: false,
          template_tasks: '[]',
          created_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning('id')
        .executeTakeFirstOrThrow();

      projectId = created.id;
      createdProject = true;

      const memberUserIds = [
        ...new Set([
          userId,
          ...plannedTasks
            .map((t) => t.assigneeUserId)
            .filter((uid): uid is string => uid !== null),
        ]),
      ];
      await ctx.trx
        .insertInto('ludy_projects.project_member')
        .values(
          memberUserIds.map((uid) => ({
            org_id: ctx.orgId,
            project_id: projectId,
            user_id: uid,
            created_at: ctx.now,
          })),
        )
        .onConflict((oc) => oc.columns(['org_id', 'project_id', 'user_id']).doNothing())
        .execute();

      const colSpecs = normalizeColumnSpecsForNewBoard(input.columns, input.language);
      if (colSpecs.length > 0) {
        const colKeys = spreadKeys(colSpecs.length);
        const insertedCols = await ctx.trx
          .insertInto('ludy_projects.project_column')
          .values(
            colSpecs.map((spec, idx) => ({
              org_id: ctx.orgId,
              project_id: projectId,
              name: spec.name,
              task_status: spec.taskStatus,
              color: spec.color,
              wip_limit: null,
              sort_key: colKeys[idx] as string,
              created_at: ctx.now,
              updated_at: ctx.now,
            })),
          )
          .returning(['id', 'project_id', 'name', 'task_status', 'color', 'wip_limit', 'sort_key', 'created_at', 'updated_at'])
          .execute();
        createdColumns = insertedCols.length;
        projectColumns = insertedCols.map((r) => ({
          id: r.id,
          projectId: r.project_id,
          name: r.name,
          taskStatus: r.task_status,
          color: r.color,
          wipLimit: r.wip_limit,
          sortKey: r.sort_key,
          createdAt: new Date(r.created_at).toISOString(),
          updatedAt: new Date(r.updated_at).toISOString(),
        }));
      }
    } else {
      const project = await loadProject(ctx.trx, ctx.orgId, input.targetProjectId!, true);
      assertNotArchived(project);
      projectId = project.id;

      // Re-verify assignee visibility under the locked project row so concurrent org -> private transitions
      // or projects.member.remove calls cannot leave a newly attached task assigned to a non-member.
      if (project.visibility === 'private') {
        const assignedUserIds = [
          ...new Set(
            plannedTasks
              .map((t) => t.assigneeUserId)
              .filter((uid): uid is string => uid !== null),
          ),
        ];
        if (assignedUserIds.length > 0) {
          const [projectMembers, orgManagers] = await Promise.all([
            ctx.trx
              .selectFrom('ludy_projects.project_member')
              .select('user_id')
              .where('org_id', '=', ctx.orgId)
              .where('project_id', '=', projectId)
              .where('user_id', 'in', assignedUserIds)
              .execute(),
            ctx.trx
              .selectFrom('ludy_kernel.tenant_member')
              .select('user_id')
              .where('org_id', '=', ctx.orgId)
              .where('role', 'in', ['owner', 'admin'])
              .where('user_id', 'in', assignedUserIds)
              .execute(),
          ]);
          const allowedUsers = new Set([
            ...projectMembers.map((pm) => pm.user_id),
            ...orgManagers.map((m) => m.user_id),
          ]);
          if (assignedUserIds.some((uid) => !allowedUsers.has(uid))) {
            throw new DomainError(
              'CONFLICT',
              409,
              'Quyền truy cập dự án riêng tư vừa thay đổi; vui lòng tải lại và thử nhập lại',
            );
          }
        }
      }

      const existingCols = await loadProjectColumns(ctx.trx, ctx.orgId, projectId, true);
      projectColumns = existingCols;

      if (input.columns.length > 0 && canManageProject(ctx.role, userId, project.owner_user_id)) {
        if (existingCols.length === 0) {
          const colSpecs = normalizeColumnSpecsForNewBoard(input.columns, input.language);
          if (colSpecs.length > 0) {
            const colKeys = spreadKeys(colSpecs.length);
            const insertedCols = await ctx.trx
              .insertInto('ludy_projects.project_column')
              .values(
                colSpecs.map((spec, idx) => ({
                  org_id: ctx.orgId,
                  project_id: projectId,
                  name: spec.name,
                  task_status: spec.taskStatus,
                  color: spec.color,
                  wip_limit: null,
                  sort_key: colKeys[idx] as string,
                  created_at: ctx.now,
                  updated_at: ctx.now,
                })),
              )
              .returning(['id', 'project_id', 'name', 'task_status', 'color', 'wip_limit', 'sort_key', 'created_at', 'updated_at'])
              .execute();
            createdColumns = insertedCols.length;
            projectColumns = insertedCols.map((r) => ({
              id: r.id,
              projectId: r.project_id,
              name: r.name,
              taskStatus: r.task_status,
              color: r.color,
              wipLimit: r.wip_limit,
              sortKey: r.sort_key,
              createdAt: new Date(r.created_at).toISOString(),
              updatedAt: new Date(r.updated_at).toISOString(),
            }));

            // Map existing non-cancelled project tasks onto the newly initialized columns by canonical status.
            const firstColByStatus = new Map<string, string>();
            for (const c of projectColumns) {
              if (!firstColByStatus.has(c.taskStatus)) firstColByStatus.set(c.taskStatus, c.id);
            }
            const statuses = [...firstColByStatus.keys()];
            const columnIds = statuses.map((s) => firstColByStatus.get(s) as string);
            if (statuses.length > 0) {
              await sql`UPDATE ludy_projects.project_task AS pt
                SET column_id = m.column_id
                FROM ludy_kernel.task AS t
                JOIN unnest(${statuses}::text[], ${columnIds}::uuid[]) AS m(task_status, column_id)
                  ON m.task_status = t.status
                WHERE pt.org_id = ${ctx.orgId}::uuid
                  AND pt.project_id = ${projectId}::uuid
                  AND pt.column_id IS NULL
                  AND t.org_id = pt.org_id
                  AND t.id = pt.task_id`.execute(ctx.trx);
            }
          }
        } else {
          const existingByLower = new Set(existingCols.map((c) => c.name.trim().toLowerCase()));
          const room = Math.max(0, PROJECT_COLUMNS_MAX - existingCols.length);
          const toAdd: Array<{ name: string; taskStatus: ProjectImportStatus; color: ProjectColumnColor }> = [];
          for (const col of input.columns) {
            if (toAdd.length >= room) break;
            const name = col.name.trim();
            if (!name) continue;
            const lower = name.toLowerCase();
            if (existingByLower.has(lower)) continue;
            existingByLower.add(lower);
            toAdd.push({
              name,
              taskStatus: col.taskStatus,
              color: col.color ?? defaultColumnColorForStatus(col.taskStatus),
            });
          }
          if (toAdd.length > 0) {
            let prevSortKey = existingCols.at(-1)?.sortKey ?? null;
            const nextKeys: string[] = [];
            for (let i = 0; i < toAdd.length; i += 1) {
              const candidate = keyBetween(prevSortKey, null);
              if (candidate.length > REBALANCE_AT) {
                const fresh = spreadKeys(existingCols.length + toAdd.length);
                const oldIds = existingCols.map((c) => c.id);
                const oldKeys = fresh.slice(0, existingCols.length);
                await sql`UPDATE ludy_projects.project_column AS pc
                  SET sort_key = v.key, updated_at = ${ctx.now}
                  FROM unnest(${oldIds}::uuid[], ${oldKeys}::text[]) AS v(id, key)
                  WHERE pc.org_id = ${ctx.orgId}::uuid
                    AND pc.project_id = ${projectId}::uuid
                    AND pc.id = v.id`.execute(ctx.trx);
                nextKeys.length = 0;
                for (let j = 0; j < toAdd.length; j += 1) {
                  nextKeys.push(fresh[existingCols.length + j] as string);
                }
                break;
              }
              nextKeys.push(candidate);
              prevSortKey = candidate;
            }
            const insertedCols = await ctx.trx
              .insertInto('ludy_projects.project_column')
              .values(
                toAdd.map((spec, idx) => ({
                  org_id: ctx.orgId,
                  project_id: projectId,
                  name: spec.name,
                  task_status: spec.taskStatus,
                  color: spec.color,
                  wip_limit: null,
                  sort_key: nextKeys[idx] as string,
                  created_at: ctx.now,
                  updated_at: ctx.now,
                })),
              )
              .returning(['id', 'project_id', 'name', 'task_status', 'color', 'wip_limit', 'sort_key', 'created_at', 'updated_at'])
              .execute();
            createdColumns = insertedCols.length;
            projectColumns = [
              ...existingCols,
              ...insertedCols.map((r) => ({
                id: r.id,
                projectId: r.project_id,
                name: r.name,
                taskStatus: r.task_status,
                color: r.color,
                wipLimit: r.wip_limit,
                sortKey: r.sort_key,
                createdAt: new Date(r.created_at).toISOString(),
                updatedAt: new Date(r.updated_at).toISOString(),
              })),
            ];
          }
        }
      }
    }

    // Build name:status column lookup now so tasks whose section disagrees with their status
    // preserve that section as a task label (within the 10/task and 50/project caps) instead of losing it.
    const colIdByNameAndStatus = new Map<string, string>();
    for (const col of projectColumns) {
      colIdByNameAndStatus.set(`${col.name.trim().toLowerCase()}:${col.taskStatus}`, col.id);
    }
    for (const task of plannedTasks) {
      if (!task.columnName) continue;
      const matchKey = `${task.columnName.trim().toLowerCase()}:${task.status}`;
      if (colIdByNameAndStatus.has(matchKey)) continue;
      const sectionLabel = task.columnName.trim().slice(0, PROJECT_IMPORT_LABEL_NAME_MAX).trim();
      if (
        sectionLabel &&
        task.labels.length < PROJECT_TASK_LABELS_MAX &&
        !task.labels.some((l) => l.trim().toLowerCase() === sectionLabel.toLowerCase())
      ) {
        task.labels.push(sectionLabel);
      }
    }

    // 8. Reuse or create scoped project labels (up to PROJECT_LABELS_MAX = 50 per project).
    const requestedLabelsByLower = new Map<string, { name: string; colorToken: ProjectLabelColorToken }>();
    for (const l of input.labels) {
      const name = l.name.trim();
      if (!name) continue;
      const lower = name.toLowerCase();
      if (!requestedLabelsByLower.has(lower)) {
        requestedLabelsByLower.set(lower, { name, colorToken: l.colorToken ?? 'neutral' });
      }
    }
    for (const task of plannedTasks) {
      for (const labelName of task.labels) {
        const name = labelName.trim();
        if (!name) continue;
        const lower = name.toLowerCase();
        if (!requestedLabelsByLower.has(lower)) {
          requestedLabelsByLower.set(lower, { name, colorToken: 'neutral' });
        }
      }
    }

    const labelIdByLower = new Map<string, string>();
    let createdLabels = 0;
    if (requestedLabelsByLower.size > 0) {
      const existingLabels = await ctx.trx
        .selectFrom('ludy_projects.project_label')
        .select(['id', 'name'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', projectId)
        .forUpdate()
        .execute();
      for (const row of existingLabels) {
        labelIdByLower.set(row.name.trim().toLowerCase(), row.id);
      }
      const labelRoom = Math.max(0, PROJECT_LABELS_MAX - existingLabels.length);
      const newLabels: Array<{ name: string; colorToken: ProjectLabelColorToken }> = [];
      for (const [lower, spec] of requestedLabelsByLower) {
        if (labelIdByLower.has(lower)) continue;
        if (newLabels.length >= labelRoom) break;
        newLabels.push(spec);
      }
      if (newLabels.length > 0) {
        const insertedLabels = await ctx.trx
          .insertInto('ludy_projects.project_label')
          .values(
            newLabels.map((l) => ({
              org_id: ctx.orgId,
              project_id: projectId,
              name: l.name,
              color_token: l.colorToken,
              description: null,
              created_at: ctx.now,
            })),
          )
          .returning(['id', 'name'])
          .execute();
        createdLabels = insertedLabels.length;
        for (const row of insertedLabels) {
          labelIdByLower.set(row.name.trim().toLowerCase(), row.id);
        }
      }
    }

    // 9. Attach created tasks to ludy_projects.project_task and link labels.
    if (createdTaskIds.length > 0) {
      const taskNumbers = await allocateProjectTaskNumbers(ctx.trx, ctx.orgId, projectId, createdTaskIds.length, ctx.now);
      let sortKeys: string[] = [];
      if (createdProject) {
        sortKeys = spreadKeys(createdTaskIds.length);
      } else {
        // Projects created or populated via projects.task.create have NULL sort_key and render via
        // sort_key ASC NULLS LAST. If any existing row has NULL sort_key, rebalance existing rows first
        // so newly imported tasks always append strictly after existing cards instead of sorting ahead of them.
        const nullSortRow = await ctx.trx
          .selectFrom('ludy_projects.project_task')
          .select('task_id')
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', projectId)
          .where('sort_key', 'is', null)
          .limit(1)
          .executeTakeFirst();

        let needsRebalance = nullSortRow !== undefined;
        if (!needsRebalance) {
          const tailRow = await ctx.trx
            .selectFrom('ludy_projects.project_task')
            .select('sort_key')
            .where('org_id', '=', ctx.orgId)
            .where('project_id', '=', projectId)
            .where('sort_key', 'is not', null)
            .orderBy('sort_key', 'desc')
            .limit(1)
            .executeTakeFirst();
          let prevKey: string | null = tailRow?.sort_key ?? null;
          if (prevKey === null) {
            sortKeys = spreadKeys(createdTaskIds.length);
          } else {
            for (let i = 0; i < createdTaskIds.length; i += 1) {
              const nextKey = keyBetween(prevKey, null);
              if (nextKey.length > REBALANCE_AT) {
                needsRebalance = true;
                break;
              }
              sortKeys.push(nextKey);
              prevKey = nextKey;
            }
          }
        }

        if (needsRebalance) {
          const { rows: existingOrderRows } = await sql<{ task_id: string }>`
            SELECT pt.task_id
              FROM ludy_projects.project_task pt
              LEFT JOIN ludy_kernel.task t
                ON t.org_id = pt.org_id AND t.id = pt.task_id
             WHERE pt.org_id = ${ctx.orgId}::uuid
               AND pt.project_id = ${projectId}::uuid
             ORDER BY pt.sort_key ASC NULLS LAST, t.due ASC NULLS LAST, t.created_at ASC, pt.task_id ASC, pt.created_at ASC`.execute(ctx.trx);
          const fresh = spreadKeys(existingOrderRows.length + createdTaskIds.length);
          if (existingOrderRows.length > 0) {
            const existingIds = existingOrderRows.map((r) => r.task_id);
            const existingKeys = fresh.slice(0, existingOrderRows.length);
            await sql`UPDATE ludy_projects.project_task AS pt
              SET sort_key = v.key
              FROM unnest(${existingIds}::uuid[], ${existingKeys}::text[]) AS v(task_id, key)
              WHERE pt.org_id = ${ctx.orgId}::uuid
                AND pt.project_id = ${projectId}::uuid
                AND pt.task_id = v.task_id`.execute(ctx.trx);
          }
          sortKeys = fresh.slice(existingOrderRows.length);
        }
      }

      const insertedProjectTasks = await ctx.trx
        .insertInto('ludy_projects.project_task')
        .values(
          createdTaskIds.map((taskId, idx) => {
            const task = plannedTasks[idx]!;
            const namedColId = task.columnName
              ? colIdByNameAndStatus.get(`${task.columnName.trim().toLowerCase()}:${task.status}`)
              : undefined;
            const columnId =
              namedColId ??
              (projectColumns.length > 0 ? resolveTaskColumnId(projectColumns, null, task.status) : null);
            return {
              org_id: ctx.orgId,
              project_id: projectId,
              task_id: taskId,
              task_number: taskNumbers[idx] ?? null,
              column_id: columnId,
              sort_key: sortKeys[idx] ?? null,
              priority: task.priority,
              issue_type: 'task' as const,
              added_by: userId,
              created_at: ctx.now,
            };
          }),
        )
        .returning(['id', 'task_id'])
        .execute();

      const projectTaskIdByTaskId = new Map(insertedProjectTasks.map((pt) => [pt.task_id, pt.id]));
      const labelJoinValues: Array<{
        org_id: string;
        project_id: string;
        project_task_id: string;
        label_id: string;
        created_at: Date;
      }> = [];

      createdTaskIds.forEach((taskId, idx) => {
        const ptId = projectTaskIdByTaskId.get(taskId);
        const task = plannedTasks[idx];
        if (!ptId || !task || task.labels.length === 0) return;
        const addedForTask = new Set<string>();
        for (const labelName of task.labels) {
          if (addedForTask.size >= PROJECT_TASK_LABELS_MAX) break;
          const labelId = labelIdByLower.get(labelName.trim().toLowerCase());
          if (!labelId || addedForTask.has(labelId)) continue;
          addedForTask.add(labelId);
          labelJoinValues.push({
            org_id: ctx.orgId,
            project_id: projectId,
            project_task_id: ptId,
            label_id: labelId,
            created_at: ctx.now,
          });
        }
      });

      if (labelJoinValues.length > 0) {
        await ctx.trx
          .insertInto('ludy_projects.project_task_label')
          .values(labelJoinValues)
          .onConflict((oc) => oc.columns(['org_id', 'project_task_id', 'label_id']).doNothing())
          .execute();
      }
    }

    // 10. Zero-PII audit (aggregate counts & IDs only; never titles, descriptions, emails, or names).
    ctx.audit({
      projectId,
      createdProject,
      sourceFormat: input.sourceFormat,
      importedTasks: createdTaskIds.length,
      createdColumns,
      createdLabels,
      assignedTasks,
      unassignedFallbackTasks,
      skippedDuplicates,
      skippedRows: rejectedRows.length,
      checklistSteps,
      tainted: true,
    });

    if (createdProject) {
      await ctx.emit('projects.project.created', { projectId, ownerUserId: userId });
    }
    await ctx.emit('projects.project.imported', {
      projectId,
      createdProject,
      importedTasks: createdTaskIds.length,
    });
    await ctx.activity(
      'projects.project',
      projectId,
      'projects.project.imported',
      `Nhập ${createdTaskIds.length} công việc vào dự án`,
    );

    return {
      projectId,
      createdProject,
      importedTasks: createdTaskIds.length,
      createdColumns,
      createdLabels,
      assignedTasks,
      unassignedFallbackTasks,
      skippedDuplicates,
      skippedRows: rejectedRows.length,
      checklistSteps,
      rejectedRows,
      taskIds: createdTaskIds,
    };
  },
});

export const projectImportCommands = [projectImport];
export const projectImportQueries = [projectImportSeats];
