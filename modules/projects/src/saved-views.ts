// SPDX-License-Identifier: AGPL-3.0-only
// Project-scoped saved views for board/list/timeline/analytics filtering & sorting (#6486, ADR-0065).
// Views stay strictly isolated per (org_id, project_id) under #2604 project_visibility and user-or-system RLS.
import { sql } from 'kysely';
import {
  PROJECT_SAVED_VIEWS_MAX,
  zProjectSavedViewDeleteInput,
  zProjectSavedViewFilters,
  zProjectSavedViewListInput,
  zProjectSavedViewRenameInput,
  zProjectSavedViewSaveInput,
  zProjectSavedViewSetSharedInput,
  zProjectSavedViewSort,
  type FilterAst,
  type ProjectSavedView,
  type ProjectSavedViewDeleteResult,
  type ProjectSavedViewFilters,
  type ProjectSavedViewListResult,
  type ProjectSavedViewMode,
  type ProjectSavedViewRenameResult,
  type ProjectSavedViewSaveResult,
  type ProjectSavedViewSetSharedResult,
  type ProjectSavedViewSort,
  filterIssues,
  tableWrite,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext } from '@ludy/kernel-runtime';
import { projectsManifest } from './manifest.ts';
import { validateProjectCustomFieldFilters } from './custom-fields.ts';
import { READERS, assertNotArchived, loadProject, userOf } from './shared.ts';

const TABLES = projectsManifest.tables;
const SAVED_VIEW_LIST_MAX = 200;

interface SavedViewRow {
  id: string;
  project_id: string;
  user_id: string;
  name: string;
  view_mode: ProjectSavedViewMode;
  filters: unknown;
  sort: unknown;
  shared: boolean;
  updated_at: Date | string;
}

function toSavedViewFilters(raw: unknown): ProjectSavedViewFilters {
  const parsed = zProjectSavedViewFilters.safeParse(raw);
  return parsed.success ? parsed.data : {};
}

function toSavedViewSort(raw: unknown): ProjectSavedViewSort | null {
  if (raw === null || raw === undefined) return null;
  const parsed = zProjectSavedViewSort.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function toSavedView(row: SavedViewRow, viewerUserId: string, isOrgAdmin: boolean): ProjectSavedView {
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    viewMode: row.view_mode,
    filters: toSavedViewFilters(row.filters),
    sort: toSavedViewSort(row.sort),
    shared: row.shared,
    ownerId: row.user_id,
    mine: row.user_id === viewerUserId,
    canChange: row.user_id === viewerUserId || (row.shared && isOrgAdmin),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function viewNotFound(): DomainError {
  return new DomainError('SAVED_VIEW_NOT_FOUND', 404, 'Không tìm thấy chế độ xem đã lưu');
}

function nameTakenError(name: string): DomainError {
  return new DomainError('SAVED_VIEW_NAME_TAKEN', 409, 'Đã có chế độ xem cùng tên', { name });
}

function isUniqueViolation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  return (error as { code?: string }).code === '23505';
}

function rethrowNameTaken(error: unknown, name: string): never {
  if (isUniqueViolation(error)) throw nameTakenError(name);
  throw error;
}

async function lockSavedViewScope(ctx: CommandContext, projectId: string, ownerUserId: string): Promise<void> {
  const key = `ludy_projects.project_saved_view:${ctx.orgId}:${projectId}:${ownerUserId}`;
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`.execute(ctx.trx);
}

async function isViewNameTaken(
  ctx: CommandContext,
  projectId: string,
  ownerUserId: string,
  name: string,
  exceptViewId?: string,
): Promise<boolean> {
  let query = ctx.trx
    .selectFrom('ludy_projects.project_saved_view')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('project_id', '=', projectId)
    .where('user_id', '=', ownerUserId)
    .where(sql<boolean>`pg_catalog.lower(name) = pg_catalog.lower(${name})`);
  if (exceptViewId !== undefined) query = query.where('id', '<>', exceptViewId);
  const existing = await query.executeTakeFirst();
  return existing !== undefined;
}

async function validateSavedViewFilters(
  ctx: CommandContext,
  projectId: string,
  filters: ProjectSavedViewFilters,
): Promise<void> {
  if (filters.bar !== undefined) {
    const issues = filterIssues('kernel.task', filters.bar as FilterAst);
    if (issues.length > 0) {
      throw new DomainError('SAVED_VIEW_INVALID', 422, 'Bộ lọc hoặc cách sắp xếp không hợp lệ', { issues });
    }
  }

  const labelIds = [...new Set(filters.labelIds ?? [])];
  if (labelIds.length > 0) {
    const found = await ctx.trx
      .selectFrom('ludy_projects.project_label')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', projectId)
      .where('id', 'in', labelIds)
      .execute();
    if (found.length !== labelIds.length) {
      throw new DomainError('SAVED_VIEW_INVALID', 422, 'Bộ lọc chứa nhãn không thuộc dự án này');
    }
  }

  if (filters.milestoneId !== undefined && filters.milestoneId !== null) {
    const ms = await ctx.trx
      .selectFrom('ludy_projects.project_milestone')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', projectId)
      .where('id', '=', filters.milestoneId)
      .executeTakeFirst();
    if (!ms) {
      throw new DomainError('SAVED_VIEW_INVALID', 422, 'Bộ lọc chứa cột mốc không thuộc dự án này');
    }
  }

  if (filters.cycleFilter?.mode === 'cycle') {
    const cycle = await ctx.trx
      .selectFrom('ludy_projects.project_cycle')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', projectId)
      .where('id', '=', filters.cycleFilter.cycleId)
      .executeTakeFirst();
    if (!cycle) {
      throw new DomainError('SAVED_VIEW_INVALID', 422, 'Bộ lọc chứa chu kỳ không thuộc dự án này');
    }
  }

  if (filters.customFields !== undefined && filters.customFields.length > 0) {
    await validateProjectCustomFieldFilters(ctx.trx, ctx.orgId, projectId, filters.customFields);
  }
}

async function lockChangeableView(
  ctx: CommandContext,
  viewerUserId: string,
  viewId: string,
  verb: 'sửa' | 'xoá',
  expectedProjectId?: string,
): Promise<SavedViewRow> {
  const seen = await ctx.trx
    .selectFrom('ludy_projects.project_saved_view')
    .select(['id', 'project_id', 'user_id', 'shared'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', viewId)
    .executeTakeFirst();
  if (!seen) throw viewNotFound();
  if (expectedProjectId !== undefined && seen.project_id !== expectedProjectId) {
    throw viewNotFound();
  }

  // Acquire parent project lock first to keep lock order aligned with new view creation (project -> project_saved_view).
  const project = await loadProject(ctx.trx, ctx.orgId, seen.project_id, true);
  assertNotArchived(project);

  if (seen.user_id !== viewerUserId && !(seen.shared && (ctx.role === 'owner' || ctx.role === 'admin'))) {
    throw new DomainError(
      'FORBIDDEN',
      403,
      `Chỉ người tạo, chủ sở hữu hoặc quản trị viên mới ${verb} được chế độ xem này`,
    );
  }

  const view = await ctx.trx
    .selectFrom('ludy_projects.project_saved_view')
    .select(['id', 'project_id', 'user_id', 'name', 'view_mode', 'filters', 'sort', 'shared', 'updated_at'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', viewId)
    .forUpdate()
    .executeTakeFirst();
  if (!view) throw viewNotFound();
  return view;
}

export const projectSavedViewList = defineQuery({
  name: 'projects.saved_view.list',
  input: zProjectSavedViewListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectSavedViewListResult> => {
    const me = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    const rows = await ctx.trx
      .selectFrom('ludy_projects.project_saved_view')
      .select(['id', 'project_id', 'user_id', 'name', 'view_mode', 'filters', 'sort', 'shared', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where((eb) => eb.or([eb('user_id', '=', me), eb('shared', '=', true)]))
      .orderBy(sql`user_id = ${me}`, 'desc')
      .orderBy(sql`pg_catalog.lower(name)`, 'asc')
      .orderBy('id', 'asc')
      .limit(SAVED_VIEW_LIST_MAX)
      .execute();

    const isOrgAdmin = ctx.role === 'owner' || ctx.role === 'admin';
    return {
      views: rows.map((row) => toSavedView(row, me, isOrgAdmin)),
    };
  },
});

export const projectSavedViewSave = defineCommand({
  name: 'projects.saved_view.save',
  input: zProjectSavedViewSaveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: READERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_saved_view', [
      'org_id',
      'id',
      'project_id',
      'user_id',
      'name',
      'view_mode',
      'filters',
      'sort',
      'shared',
      'created_at',
      'updated_at',
    ]),
  ],
  target: (input) =>
    'viewId' in input
      ? { type: 'projects.project_saved_view', id: input.viewId }
      : { type: 'projects.project', id: input.projectId },
  handler: async (ctx, input): Promise<ProjectSavedViewSaveResult> => {
    const me = userOf(ctx.actor);
    const isOrgAdmin = ctx.role === 'owner' || ctx.role === 'admin';
    const filters = input.filters ?? {};
    const sort = input.sort ?? null;

    if ('viewId' in input) {
      const existing = await lockChangeableView(ctx, me, input.viewId, 'sửa', input.projectId);
      if (existing.shared && ctx.role === 'viewer') {
        throw new DomainError('FORBIDDEN', 403, 'Người chỉ xem không sửa được chế độ xem chia sẻ');
      }
      await validateSavedViewFilters(ctx, existing.project_id, filters);
      const nextViewMode = input.viewMode ?? existing.view_mode;
      const nextSort = input.sort === undefined ? toSavedViewSort(existing.sort) : sort;
      const updated = await ctx.trx
        .updateTable('ludy_projects.project_saved_view')
        .set({
          view_mode: nextViewMode,
          filters: JSON.stringify(filters),
          ...(input.sort === undefined ? {} : { sort: sort === null ? null : JSON.stringify(sort) }),
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .returning(['id', 'project_id', 'user_id', 'name', 'view_mode', 'filters', 'sort', 'shared', 'updated_at'])
        .executeTakeFirstOrThrow();

      const view = toSavedView(
        {
          ...updated,
          filters,
          sort: nextSort,
        },
        me,
        isOrgAdmin,
      );
      ctx.audit({ projectId: existing.project_id, viewId: existing.id, viewMode: view.viewMode, updated: true });
      return { viewId: view.id, view };
    }

    if (input.shared && ctx.role === 'viewer') {
      throw new DomainError('FORBIDDEN', 403, 'Người chỉ xem không chia sẻ được chế độ xem');
    }

    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);
    await lockSavedViewScope(ctx, project.id, me);
    await validateSavedViewFilters(ctx, project.id, filters);

    const name = input.name.trim();
    const { n } = await ctx.trx
      .selectFrom('ludy_projects.project_saved_view')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('user_id', '=', me)
      .executeTakeFirstOrThrow();
    if (Number(n) >= PROJECT_SAVED_VIEWS_MAX) {
      throw new DomainError(
        'PROJECT_SAVED_VIEWS_LIMIT',
        422,
        `Mỗi người chỉ lưu tối đa ${PROJECT_SAVED_VIEWS_MAX} chế độ xem trong một dự án`,
      );
    }

    if (await isViewNameTaken(ctx, project.id, me, name)) {
      throw nameTakenError(name);
    }

    const viewMode: ProjectSavedViewMode = input.viewMode ?? 'board';
    const shared = Boolean(input.shared);
    const inserted = await ctx.trx
      .insertInto('ludy_projects.project_saved_view')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        user_id: me,
        name,
        view_mode: viewMode,
        filters: JSON.stringify(filters),
        sort: sort === null ? null : JSON.stringify(sort),
        shared,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id', 'project_id', 'user_id', 'name', 'view_mode', 'filters', 'sort', 'shared', 'updated_at'])
      .executeTakeFirstOrThrow()
      .catch((error: unknown) => rethrowNameTaken(error, name));

    const view = toSavedView(
      {
        ...inserted,
        filters,
        sort,
      },
      me,
      isOrgAdmin,
    );
    ctx.audit({ projectId: project.id, viewId: view.id, viewMode: view.viewMode, shared });
    return { viewId: view.id, view };
  },
});

export const projectSavedViewRename = defineCommand({
  name: 'projects.saved_view.rename',
  input: zProjectSavedViewRenameInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: READERS,
  writes: [tableWrite(TABLES, 'ludy_projects', 'project_saved_view', ['name', 'updated_at'])],
  target: (input) => ({ type: 'projects.project_saved_view', id: input.viewId }),
  handler: async (ctx, input): Promise<ProjectSavedViewRenameResult> => {
    const me = userOf(ctx.actor);
    const existing = await lockChangeableView(ctx, me, input.viewId, 'sửa');
    if (existing.shared && ctx.role === 'viewer') {
      throw new DomainError('FORBIDDEN', 403, 'Người chỉ xem không sửa được chế độ xem chia sẻ');
    }
    await lockSavedViewScope(ctx, existing.project_id, existing.user_id);

    const name = input.name.trim();
    if (await isViewNameTaken(ctx, existing.project_id, existing.user_id, name, existing.id)) {
      throw nameTakenError(name);
    }

    await ctx.trx
      .updateTable('ludy_projects.project_saved_view')
      .set({ name, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute()
      .catch((error: unknown) => rethrowNameTaken(error, name));

    ctx.audit({ projectId: existing.project_id, viewId: existing.id });
    return { viewId: existing.id, name };
  },
});

export const projectSavedViewSetShared = defineCommand({
  name: 'projects.saved_view.set_shared',
  input: zProjectSavedViewSetSharedInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: READERS,
  writes: [tableWrite(TABLES, 'ludy_projects', 'project_saved_view', ['shared', 'updated_at'])],
  target: (input) => ({ type: 'projects.project_saved_view', id: input.viewId }),
  handler: async (ctx, input): Promise<ProjectSavedViewSetSharedResult> => {
    const me = userOf(ctx.actor);
    if (input.shared && ctx.role === 'viewer') {
      throw new DomainError('FORBIDDEN', 403, 'Người chỉ xem không chia sẻ được chế độ xem');
    }
    const existing = await lockChangeableView(ctx, me, input.viewId, 'sửa');
    if (existing.user_id !== me && !input.shared) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người tạo mới chuyển được chế độ xem này về riêng tư');
    }

    await ctx.trx
      .updateTable('ludy_projects.project_saved_view')
      .set({ shared: input.shared, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({ projectId: existing.project_id, viewId: existing.id, shared: input.shared });
    return { viewId: existing.id, shared: input.shared };
  },
});

export const projectSavedViewDelete = defineCommand({
  name: 'projects.saved_view.delete',
  input: zProjectSavedViewDeleteInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: READERS,
  writes: [tableWrite(TABLES, 'ludy_projects', 'project_saved_view', ['org_id', 'id', 'project_id', 'user_id'])],
  target: (input) => ({ type: 'projects.project_saved_view', id: input.viewId }),
  handler: async (ctx, input): Promise<ProjectSavedViewDeleteResult> => {
    const me = userOf(ctx.actor);
    const existing = await lockChangeableView(ctx, me, input.viewId, 'xoá');

    await ctx.trx
      .deleteFrom('ludy_projects.project_saved_view')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({ projectId: existing.project_id, viewId: existing.id });
    return { viewId: existing.id };
  },
});

export const projectSavedViewCommands = [
  projectSavedViewSave,
  projectSavedViewRename,
  projectSavedViewSetShared,
  projectSavedViewDelete,
];

export const projectSavedViewQueries = [projectSavedViewList];
