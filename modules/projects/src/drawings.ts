// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 44B Slice 1 (#13028): Project Drawing & Document Revision
// Register commands and queries.
// Every state write runs through Runtime.execute() with canonical lock ordering
// (project -> project_drawings -> project_drawing_revisions), manager-only RBAC
// (owner / admin / project owner matching RLS project_owner_write_allowed),
// atomic approve_ifc superseding, approved/superseded immutability enforcement,
// and blob cleanup enqueue on mutable revision deletion.
import { sql } from 'kysely';
import {
  PROJECT_DRAWING_REVISIONS_MAX_PER_DRAWING,
  auditValue,
  tableWrite,
  zProjectDrawingArchiveInput,
  zProjectDrawingCreateInput,
  zProjectDrawingDeleteInput,
  zProjectDrawingGetInput,
  zProjectDrawingListInput,
  zProjectDrawingRevisionApproveIfcInput,
  zProjectDrawingRevisionCreateInput,
  zProjectDrawingRevisionDeleteInput,
  zProjectDrawingRevisionDownloadMetaInput,
  zProjectDrawingRevisionFindByUploadTokenInput,
  zProjectDrawingRevisionListInput,
  zProjectDrawingRevisionSupersedeInput,
  zProjectDrawingUpdateInput,
  type ProjectDrawingDeleteResult,
  type ProjectDrawingDetail,
  type ProjectDrawingDisciplineContract,
  type ProjectDrawingListResult,
  type ProjectDrawingMutateResult,
  type ProjectDrawingRevisionAllowedMime,
  type ProjectDrawingRevisionDeleteResult,
  type ProjectDrawingRevisionItem,
  type ProjectDrawingRevisionListResult,
  type ProjectDrawingRevisionMutateResult,
  type ProjectDrawingRevisionStatusContract,
  type ProjectDrawingStatusContract,
  type ProjectDrawingSummary,
  type ProjectDrawingView,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
} from '@ludy/kernel-runtime';
import { toIso } from './expenses.ts';
import { projectsManifest } from './manifest.ts';
import {
  READERS,
  WRITERS,
  assertCanManage,
  assertNotArchived,
  canManageProject,
  loadProject,
  memberProfilesMap,
  ownerDisplayName,
  userOf,
  type MemberProfile,
  type ProjectRow,
  type Trx,
} from './shared.ts';

const TABLES = projectsManifest.tables;
const DRAWING_COLS = TABLES.ludy_projects.project_drawings;
const REVISION_COLS = TABLES.ludy_projects.project_drawing_revisions;

const projectTarget = (input: { projectId: string }) => ({
  type: 'projects.project',
  id: input.projectId,
});

const drawingNotFound = () =>
  new DomainError('PROJECT_DRAWING_NOT_FOUND', 404, 'Không tìm thấy bản vẽ này trong dự án');

const revisionNotFound = () =>
  new DomainError('PROJECT_DRAWING_REVISION_NOT_FOUND', 404, 'Không tìm thấy phiên bản bản vẽ này');

const drawingStale = () =>
  new DomainError(
    'PROJECT_DRAWING_STALE',
    409,
    'Bản vẽ vừa được cập nhật bởi thao tác khác, vui lòng tải lại trước khi lưu',
  );

const revisionStale = () =>
  new DomainError(
    'PROJECT_DRAWING_REVISION_STALE',
    409,
    'Phiên bản bản vẽ vừa được cập nhật bởi thao tác khác, vui lòng tải lại trước khi lưu',
  );

const drawingArchived = () =>
  new DomainError(
    'PROJECT_DRAWING_ARCHIVED',
    409,
    'Bản vẽ đang ở trạng thái lưu trữ, vui lòng khôi phục trước khi chỉnh sửa hoặc phát hành phiên bản',
  );

function isPgErrorCode(err: unknown, code: string): boolean {
  if (!err || typeof err !== 'object') return false;
  if ((err as { code?: unknown }).code === code) return true;
  const cause = (err as { cause?: unknown }).cause;
  return Boolean(cause && typeof cause === 'object' && (cause as { code?: unknown }).code === code);
}

function pgConstraintName(err: unknown): string {
  if (!err || typeof err !== 'object') return '';
  const direct = (err as { constraint?: unknown }).constraint;
  if (typeof direct === 'string') return direct;
  const cause = (err as { cause?: unknown }).cause;
  if (cause && typeof cause === 'object') {
    const nested = (cause as { constraint?: unknown }).constraint;
    if (typeof nested === 'string') return nested;
  }
  return '';
}

function nextMonotonicTimestamp(now: Date, previous: Date | string): Date {
  const prevMs = new Date(toIso(previous)).getTime();
  return new Date(Math.max(now.getTime(), prevMs + 1));
}

function assertExpectedUpdatedAt(
  actual: Date | string,
  expected: string | undefined,
  makeError: () => DomainError,
): void {
  if (expected === undefined) return;
  if (toIso(actual) !== expected) {
    throw makeError();
  }
}

function escapeIlike(term: string): string {
  return term.replace(/[\\%_]/g, (c) => `\\${c}`);
}

async function loadDrawingProject(
  trx: Trx,
  orgId: string,
  projectId: string,
  lock: boolean | 'share',
): Promise<ProjectRow> {
  try {
    return await loadProject(trx, orgId, projectId, lock);
  } catch (err) {
    if (err instanceof DomainError && err.code === 'PROJECT_NOT_FOUND') {
      const tmpl = await trx
        .selectFrom('ludy_projects.project')
        .select('id')
        .where('org_id', '=', orgId)
        .where('id', '=', projectId)
        .where('is_template', '=', true)
        .executeTakeFirst();
      if (tmpl) {
        throw new DomainError(
          'PROJECT_TEMPLATE_FORBIDDEN',
          409,
          'Không thể quản lý bản vẽ hoặc phiên bản trên mẫu dự án',
        );
      }
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Raw rows & hydrators
// ---------------------------------------------------------------------------

interface RawDrawingRow {
  id: string;
  project_id: string;
  drawing_number: string;
  title: string;
  discipline: ProjectDrawingDisciplineContract;
  sheet_size: string;
  scale_label: string;
  description: string;
  status: ProjectDrawingStatusContract;
  portal_visible: boolean;
  created_by: string;
  created_at: Date | string;
  updated_at: Date | string;
}

interface RawRevisionRow {
  id: string;
  project_id: string;
  drawing_id: string;
  revision_code: string;
  status: ProjectDrawingRevisionStatusContract;
  is_current: boolean;
  storage_key: string;
  filename: string;
  mime_type: ProjectDrawingRevisionAllowedMime;
  byte_size: number;
  sha256: string;
  change_summary: string;
  review_note: string;
  approved_by: string | null;
  approved_at: Date | string | null;
  superseded_at: Date | string | null;
  created_by: string;
  created_at: Date | string;
  updated_at: Date | string;
}

const DRAWING_SELECT_COLS = [
  'id',
  'project_id',
  'drawing_number',
  'title',
  'discipline',
  'sheet_size',
  'scale_label',
  'description',
  'status',
  'portal_visible',
  'created_by',
  'created_at',
  'updated_at',
] as const;

const REVISION_SELECT_COLS = [
  'id',
  'project_id',
  'drawing_id',
  'revision_code',
  'status',
  'is_current',
  'storage_key',
  'filename',
  'mime_type',
  'byte_size',
  'sha256',
  'change_summary',
  'review_note',
  'approved_by',
  'approved_at',
  'superseded_at',
  'created_by',
  'created_at',
  'updated_at',
] as const;

function hydrateRevision(
  row: RawRevisionRow,
  profiles: Map<string, MemberProfile>,
): ProjectDrawingRevisionItem {
  return {
    id: row.id,
    projectId: row.project_id,
    drawingId: row.drawing_id,
    revisionCode: row.revision_code,
    status: row.status,
    isCurrent: row.is_current,
    filename: row.filename,
    mimeType: row.mime_type,
    byteSize: row.byte_size,
    sha256: row.sha256,
    changeSummary: row.change_summary,
    reviewNote: row.review_note,
    approvedBy: row.approved_by,
    approvedByName: ownerDisplayName(profiles, row.approved_by),
    approvedAt: row.approved_at ? toIso(row.approved_at) : null,
    supersededAt: row.superseded_at ? toIso(row.superseded_at) : null,
    createdBy: row.created_by,
    createdByName: ownerDisplayName(profiles, row.created_by),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

async function hydrateDrawingsBatch(
  trx: Trx,
  orgId: string,
  projectId: string,
  rows: RawDrawingRow[],
): Promise<ProjectDrawingView[]> {
  if (rows.length === 0) return [];
  const drawingIds = rows.map((r) => r.id);

  // Bounded batch queries: grouped counts, current IFC rows (<= 1 per drawing),
  // and latest revision per drawing via DISTINCT ON (<= 1 per drawing).
  const [countRows, currentRows, latestRows] = await Promise.all([
    trx
      .selectFrom('ludy_projects.project_drawing_revisions')
      .select(['drawing_id', sql<number>`pg_catalog.count(*)::integer`.as('cnt')])
      .where('org_id', '=', orgId)
      .where('project_id', '=', projectId)
      .where('drawing_id', 'in', drawingIds)
      .groupBy('drawing_id')
      .execute(),
    trx
      .selectFrom('ludy_projects.project_drawing_revisions')
      .select(REVISION_SELECT_COLS)
      .where('org_id', '=', orgId)
      .where('project_id', '=', projectId)
      .where('drawing_id', 'in', drawingIds)
      .where('is_current', '=', true)
      .where('status', '=', 'approved_ifc')
      .execute() as Promise<RawRevisionRow[]>,
    trx
      .selectFrom('ludy_projects.project_drawing_revisions')
      .distinctOn('drawing_id')
      .select(REVISION_SELECT_COLS)
      .where('org_id', '=', orgId)
      .where('project_id', '=', projectId)
      .where('drawing_id', 'in', drawingIds)
      .orderBy('drawing_id', 'asc')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .execute() as Promise<RawRevisionRow[]>,
  ]);

  const userIds = new Set<string>();
  for (const d of rows) userIds.add(d.created_by);
  for (const r of currentRows) {
    userIds.add(r.created_by);
    if (r.approved_by) userIds.add(r.approved_by);
  }
  for (const r of latestRows) {
    userIds.add(r.created_by);
    if (r.approved_by) userIds.add(r.approved_by);
  }
  const profiles = await memberProfilesMap(trx, [...userIds]);

  const countsByDrawing = new Map<string, number>();
  for (const c of countRows) countsByDrawing.set(c.drawing_id, Number(c.cnt));
  const currentByDrawing = new Map<string, RawRevisionRow>();
  for (const r of currentRows) currentByDrawing.set(r.drawing_id, r);
  const latestByDrawing = new Map<string, RawRevisionRow>();
  for (const r of latestRows) latestByDrawing.set(r.drawing_id, r);

  return rows.map((row) => {
    const currentRow = currentByDrawing.get(row.id) ?? null;
    const latestRow = latestByDrawing.get(row.id) ?? null;
    return {
      id: row.id,
      projectId: row.project_id,
      drawingNumber: row.drawing_number,
      title: row.title,
      discipline: row.discipline,
      sheetSize: row.sheet_size,
      scaleLabel: row.scale_label,
      description: row.description,
      status: row.status,
      portalVisible: row.portal_visible,
      revisionCount: countsByDrawing.get(row.id) ?? 0,
      currentRevision: currentRow ? hydrateRevision(currentRow, profiles) : null,
      latestRevision: latestRow ? hydrateRevision(latestRow, profiles) : null,
      createdBy: row.created_by,
      createdByName: ownerDisplayName(profiles, row.created_by),
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  });
}

export async function loadProjectDrawingSummary(
  trx: Trx,
  orgId: string,
  projectId: string,
): Promise<ProjectDrawingSummary> {
  const [drawingAgg, revAgg] = await Promise.all([
    sql<{
      total_drawings: number;
      active_drawings: number;
      archived_drawings: number;
      with_current_ifc: number;
      portal_visible_count: number;
    }>`
      SELECT
        pg_catalog.count(*)::integer AS total_drawings,
        pg_catalog.count(*) FILTER (WHERE d.status = 'active')::integer AS active_drawings,
        pg_catalog.count(*) FILTER (WHERE d.status = 'archived')::integer AS archived_drawings,
        pg_catalog.count(*) FILTER (
          WHERE d.status = 'active'
            AND EXISTS (
              SELECT 1
              FROM ludy_projects.project_drawing_revisions r
              WHERE r.org_id = d.org_id
                AND r.project_id = d.project_id
                AND r.drawing_id = d.id
                AND r.status = 'approved_ifc'
                AND r.is_current = true
            )
        )::integer AS with_current_ifc,
        pg_catalog.count(*) FILTER (WHERE d.status = 'active' AND d.portal_visible = true)::integer AS portal_visible_count
      FROM ludy_projects.project_drawings d
      WHERE d.org_id = ${orgId}::uuid
        AND d.project_id = ${projectId}::uuid`.execute(trx),
    sql<{
      total_revisions: number;
      pending_review_revisions: number;
    }>`
      SELECT
        pg_catalog.count(*)::integer AS total_revisions,
        pg_catalog.count(*) FILTER (WHERE r.status = 'in_review')::integer AS pending_review_revisions
      FROM ludy_projects.project_drawing_revisions r
      WHERE r.org_id = ${orgId}::uuid
        AND r.project_id = ${projectId}::uuid`.execute(trx),
  ]);

  const d = drawingAgg.rows[0];
  const r = revAgg.rows[0];
  const activeDrawings = Number(d?.active_drawings ?? 0);
  const withCurrentIfc = Number(d?.with_current_ifc ?? 0);

  return {
    totalDrawings: Number(d?.total_drawings ?? 0),
    activeDrawings,
    archivedDrawings: Number(d?.archived_drawings ?? 0),
    withCurrentIfc,
    missingIfc: Math.max(0, activeDrawings - withCurrentIfc),
    portalVisibleCount: Number(d?.portal_visible_count ?? 0),
    totalRevisions: Number(r?.total_revisions ?? 0),
    pendingReviewRevisions: Number(r?.pending_review_revisions ?? 0),
  };
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export const projectDrawingList = defineQuery({
  name: 'projects.drawing.list',
  input: zProjectDrawingListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectDrawingListResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadDrawingProject(ctx.trx, ctx.orgId, input.projectId, false);
    let q = ctx.trx
      .selectFrom('ludy_projects.project_drawings')
      .select(DRAWING_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id);

    if (input.discipline !== undefined) {
      q = q.where('discipline', '=', input.discipline);
    }
    if (input.status !== undefined) {
      q = q.where('status', '=', input.status);
    }
    if (input.portalVisible !== undefined) {
      q = q.where('portal_visible', '=', input.portalVisible);
    }
    if (input.ifcFilter === 'has_ifc') {
      q = q.where((eb) =>
        eb.exists(
          eb
            .selectFrom('ludy_projects.project_drawing_revisions as r')
            .select(sql<number>`1`.as('one'))
            .whereRef('r.org_id', '=', 'ludy_projects.project_drawings.org_id')
            .whereRef('r.project_id', '=', 'ludy_projects.project_drawings.project_id')
            .whereRef('r.drawing_id', '=', 'ludy_projects.project_drawings.id')
            .where('r.status', '=', 'approved_ifc')
            .where('r.is_current', '=', true),
        ),
      );
    } else if (input.ifcFilter === 'missing_ifc') {
      q = q.where('status', '=', 'active').where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('ludy_projects.project_drawing_revisions as r')
              .select(sql<number>`1`.as('one'))
              .whereRef('r.org_id', '=', 'ludy_projects.project_drawings.org_id')
              .whereRef('r.project_id', '=', 'ludy_projects.project_drawings.project_id')
              .whereRef('r.drawing_id', '=', 'ludy_projects.project_drawings.id')
              .where('r.status', '=', 'approved_ifc')
              .where('r.is_current', '=', true),
          ),
        ),
      );
    }
    if (input.search && input.search.length > 0) {
      const pattern = `%${escapeIlike(input.search)}%`;
      q = q.where((eb) =>
        eb.or([
          eb('drawing_number', 'ilike', pattern),
          eb('title', 'ilike', pattern),
          eb('description', 'ilike', pattern),
          // Parity with mobile client-side filterDrawings(): match current approved_ifc revision
          // code and latest revision code (ordered identically to hydrateDrawingsBatch).
          eb.exists(
            eb
              .selectFrom('ludy_projects.project_drawing_revisions as r')
              .select(sql<number>`1`.as('one'))
              .whereRef('r.org_id', '=', 'ludy_projects.project_drawings.org_id')
              .whereRef('r.project_id', '=', 'ludy_projects.project_drawings.project_id')
              .whereRef('r.drawing_id', '=', 'ludy_projects.project_drawings.id')
              .where('r.status', '=', 'approved_ifc')
              .where('r.is_current', '=', true)
              .where('r.revision_code', 'ilike', pattern),
          ),
          sql<boolean>`COALESCE((
            SELECT lr.revision_code
            FROM ludy_projects.project_drawing_revisions lr
            WHERE lr.org_id = ludy_projects.project_drawings.org_id
              AND lr.project_id = ludy_projects.project_drawings.project_id
              AND lr.drawing_id = ludy_projects.project_drawings.id
            ORDER BY lr.created_at DESC, lr.id DESC
            LIMIT 1
          ) ILIKE ${pattern}, false)`,
        ]),
      );
    }

    const rows = (await q
      .orderBy('status', 'asc')
      .orderBy('drawing_number', 'asc')
      .orderBy('id', 'asc')
      .limit(input.limit)
      .execute()) as RawDrawingRow[];

    const [items, summary] = await Promise.all([
      hydrateDrawingsBatch(ctx.trx, ctx.orgId, project.id, rows),
      loadProjectDrawingSummary(ctx.trx, ctx.orgId, project.id),
    ]);

    return {
      items,
      summary,
      canManage:
        canManageProject(ctx.role, userId, project.owner_user_id) && project.status !== 'archived',
    };
  },
});

export const projectDrawingGet = defineQuery({
  name: 'projects.drawing.get',
  input: zProjectDrawingGetInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectDrawingDetail> => {
    const userId = userOf(ctx.actor);
    const project = await loadDrawingProject(ctx.trx, ctx.orgId, input.projectId, false);
    const row = (await ctx.trx
      .selectFrom('ludy_projects.project_drawings')
      .select(DRAWING_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.drawingId)
      .executeTakeFirst()) as RawDrawingRow | undefined;
    if (!row) throw drawingNotFound();

    const revRows = (await ctx.trx
      .selectFrom('ludy_projects.project_drawing_revisions')
      .select(REVISION_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('drawing_id', '=', row.id)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .execute()) as RawRevisionRow[];

    const userIds = new Set<string>([row.created_by]);
    for (const r of revRows) {
      userIds.add(r.created_by);
      if (r.approved_by) userIds.add(r.approved_by);
    }
    const profiles = await memberProfilesMap(ctx.trx, [...userIds]);
    const revisions = revRows.map((r) => hydrateRevision(r, profiles));
    const currentRevision =
      revisions.find((r) => r.isCurrent && r.status === 'approved_ifc') ?? null;
    const latestRevision = revisions[0] ?? null;

    return {
      drawing: {
        id: row.id,
        projectId: row.project_id,
        drawingNumber: row.drawing_number,
        title: row.title,
        discipline: row.discipline,
        sheetSize: row.sheet_size,
        scaleLabel: row.scale_label,
        description: row.description,
        status: row.status,
        portalVisible: row.portal_visible,
        revisionCount: revisions.length,
        currentRevision,
        latestRevision,
        createdBy: row.created_by,
        createdByName: ownerDisplayName(profiles, row.created_by),
        createdAt: toIso(row.created_at),
        updatedAt: toIso(row.updated_at),
      },
      revisions,
      canManage:
        canManageProject(ctx.role, userId, project.owner_user_id) && project.status !== 'archived',
    };
  },
});

export const projectDrawingRevisionList = defineQuery({
  name: 'projects.drawing_revision.list',
  input: zProjectDrawingRevisionListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectDrawingRevisionListResult> => {
    const project = await loadDrawingProject(ctx.trx, ctx.orgId, input.projectId, false);
    const drawing = await ctx.trx
      .selectFrom('ludy_projects.project_drawings')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.drawingId)
      .executeTakeFirst();
    if (!drawing) throw drawingNotFound();

    const rows = (await ctx.trx
      .selectFrom('ludy_projects.project_drawing_revisions')
      .select(REVISION_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('drawing_id', '=', drawing.id)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .execute()) as RawRevisionRow[];

    const userIds = new Set<string>();
    for (const r of rows) {
      userIds.add(r.created_by);
      if (r.approved_by) userIds.add(r.approved_by);
    }
    const profiles = await memberProfilesMap(ctx.trx, [...userIds]);
    return { items: rows.map((r) => hydrateRevision(r, profiles)) };
  },
});

export interface ProjectDrawingRevisionDownloadMeta {
  revisionId: string;
  projectId: string;
  drawingId: string;
  storageKey: string;
  filename: string;
  mimeType: ProjectDrawingRevisionAllowedMime;
  byteSize: number;
  sha256: string;
}

export const projectDrawingRevisionDownloadMeta = defineQuery({
  name: 'projects.drawing_revision.download_meta',
  input: zProjectDrawingRevisionDownloadMetaInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectDrawingRevisionDownloadMeta> => {
    const row = (await ctx.trx
      .selectFrom('ludy_projects.project_drawing_revisions')
      .select([
        'id',
        'project_id',
        'drawing_id',
        'storage_key',
        'filename',
        'mime_type',
        'byte_size',
        'sha256',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.revisionId)
      .executeTakeFirst()) as
      | {
          id: string;
          project_id: string;
          drawing_id: string;
          storage_key: string;
          filename: string;
          mime_type: ProjectDrawingRevisionAllowedMime;
          byte_size: number;
          sha256: string;
        }
      | undefined;
    if (!row) throw revisionNotFound();

    return {
      revisionId: row.id,
      projectId: row.project_id,
      drawingId: row.drawing_id,
      storageKey: row.storage_key,
      filename: row.filename,
      mimeType: row.mime_type,
      byteSize: row.byte_size,
      sha256: row.sha256,
    };
  },
});

export type ProjectDrawingRevisionUploadTokenLookupResult =
  | { status: 'not_found' }
  | { status: 'foreign_owner' }
  | { status: 'ok'; result: ProjectDrawingRevisionMutateResult };

export const projectDrawingRevisionFindByUploadToken = defineQuery({
  name: 'projects.drawing_revision.find_by_upload_token',
  input: zProjectDrawingRevisionFindByUploadTokenInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectDrawingRevisionUploadTokenLookupResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadDrawingProject(ctx.trx, ctx.orgId, input.projectId, false);
    if (!canManageProject(ctx.role, userId, project.owner_user_id)) {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Chỉ quản lý dự án, quản trị viên hoặc chủ sở hữu mới có thể tải phiên bản bản vẽ',
      );
    }
    const drawingRow = (await ctx.trx
      .selectFrom('ludy_projects.project_drawings')
      .select(DRAWING_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.drawingId)
      .executeTakeFirst()) as RawDrawingRow | undefined;
    if (!drawingRow) throw drawingNotFound();

    const revRow = (await ctx.trx
      .selectFrom('ludy_projects.project_drawing_revisions')
      .select(REVISION_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('drawing_id', '=', drawingRow.id)
      .where('client_upload_token', '=', input.clientUploadToken.toLowerCase())
      .executeTakeFirst()) as RawRevisionRow | undefined;
    if (!revRow) return { status: 'not_found' };
    if (revRow.created_by !== userId) return { status: 'foreign_owner' };

    const userIds = new Set<string>([revRow.created_by]);
    if (revRow.approved_by) userIds.add(revRow.approved_by);
    const [[drawing], profiles, summary] = await Promise.all([
      hydrateDrawingsBatch(ctx.trx, ctx.orgId, project.id, [drawingRow]),
      memberProfilesMap(ctx.trx, [...userIds]),
      loadProjectDrawingSummary(ctx.trx, ctx.orgId, project.id),
    ]);

    return {
      status: 'ok',
      result: {
        drawing: drawing!,
        revision: hydrateRevision(revRow, profiles),
        summary,
      },
    };
  },
});

// ---------------------------------------------------------------------------
// Drawing Commands
// ---------------------------------------------------------------------------

export const projectDrawingCreate = defineCommand({
  name: 'projects.drawing.create',
  input: zProjectDrawingCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_drawings', [
      'org_id',
      'project_id',
      'drawing_number',
      'title',
      'discipline',
      'sheet_size',
      'scale_label',
      'description',
      'status',
      'portal_visible',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectDrawingMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadDrawingProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    let row: RawDrawingRow;
    try {
      row = (await ctx.trx
        .insertInto('ludy_projects.project_drawings')
        .values({
          org_id: ctx.orgId,
          project_id: project.id,
          drawing_number: input.drawingNumber,
          title: input.title,
          discipline: input.discipline,
          sheet_size: input.sheetSize,
          scale_label: input.scaleLabel,
          description: input.description,
          status: 'active',
          portal_visible: input.portalVisible,
          created_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning(DRAWING_SELECT_COLS)
        .executeTakeFirstOrThrow()) as RawDrawingRow;
    } catch (error) {
      if (isPgErrorCode(error, '23505')) {
        throw new DomainError(
          'PROJECT_DRAWING_NUMBER_TAKEN',
          409,
          'Số hiệu bản vẽ này đã tồn tại trong dự án',
        );
      }
      throw error;
    }

    const [[drawing], summary] = await Promise.all([
      hydrateDrawingsBatch(ctx.trx, ctx.orgId, project.id, [row]),
      loadProjectDrawingSummary(ctx.trx, ctx.orgId, project.id),
    ]);

    ctx.audit({
      projectId: project.id,
      drawingId: row.id,
      drawingNumber: row.drawing_number,
      discipline: row.discipline,
      portalVisible: row.portal_visible,
      title: auditValue(DRAWING_COLS, 'title', row.title),
    });
    await ctx.emit('projects.drawing.created', {
      projectId: project.id,
      drawingId: row.id,
      drawingNumber: row.drawing_number,
      discipline: row.discipline,
    });

    return { drawing: drawing!, summary };
  },
});

export const projectDrawingUpdate = defineCommand({
  name: 'projects.drawing.update',
  input: zProjectDrawingUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_drawings', [
      'drawing_number',
      'title',
      'discipline',
      'sheet_size',
      'scale_label',
      'description',
      'portal_visible',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectDrawingMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadDrawingProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_drawings')
      .select(DRAWING_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.drawingId)
      .forUpdate()
      .executeTakeFirst()) as RawDrawingRow | undefined;
    if (!existing) throw drawingNotFound();

    assertExpectedUpdatedAt(existing.updated_at, input.expectedUpdatedAt, drawingStale);
    if (existing.status === 'archived') {
      throw drawingArchived();
    }

    let updated: RawDrawingRow;
    try {
      updated = (await ctx.trx
        .updateTable('ludy_projects.project_drawings')
        .set({
          drawing_number: input.drawingNumber ?? existing.drawing_number,
          title: input.title ?? existing.title,
          discipline: input.discipline ?? existing.discipline,
          sheet_size: input.sheetSize ?? existing.sheet_size,
          scale_label: input.scaleLabel ?? existing.scale_label,
          description: input.description ?? existing.description,
          portal_visible: input.portalVisible ?? existing.portal_visible,
          updated_at: nextMonotonicTimestamp(ctx.now, existing.updated_at),
        })
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', existing.id)
        .returning(DRAWING_SELECT_COLS)
        .executeTakeFirstOrThrow()) as RawDrawingRow;
    } catch (error) {
      if (isPgErrorCode(error, '23505')) {
        throw new DomainError(
          'PROJECT_DRAWING_NUMBER_TAKEN',
          409,
          'Số hiệu bản vẽ này đã tồn tại trong dự án',
        );
      }
      throw error;
    }

    const [[drawing], summary] = await Promise.all([
      hydrateDrawingsBatch(ctx.trx, ctx.orgId, project.id, [updated]),
      loadProjectDrawingSummary(ctx.trx, ctx.orgId, project.id),
    ]);

    ctx.audit({
      projectId: project.id,
      drawingId: updated.id,
      drawingNumber: updated.drawing_number,
      discipline: updated.discipline,
      portalVisible: updated.portal_visible,
      title: auditValue(DRAWING_COLS, 'title', updated.title),
    });
    await ctx.emit('projects.drawing.updated', {
      projectId: project.id,
      drawingId: updated.id,
      drawingNumber: updated.drawing_number,
      portalVisible: updated.portal_visible,
    });

    return { drawing: drawing!, summary };
  },
});

export const projectDrawingArchive = defineCommand({
  name: 'projects.drawing.archive',
  input: zProjectDrawingArchiveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_drawings', [
      'status',
      'portal_visible',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectDrawingMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadDrawingProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_drawings')
      .select(DRAWING_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.drawingId)
      .forUpdate()
      .executeTakeFirst()) as RawDrawingRow | undefined;
    if (!existing) throw drawingNotFound();

    assertExpectedUpdatedAt(existing.updated_at, input.expectedUpdatedAt, drawingStale);

    const nextPortalVisible = input.status === 'archived' ? false : existing.portal_visible;

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_drawings')
      .set({
        status: input.status,
        portal_visible: nextPortalVisible,
        updated_at: nextMonotonicTimestamp(ctx.now, existing.updated_at),
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning(DRAWING_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawDrawingRow;

    const [[drawing], summary] = await Promise.all([
      hydrateDrawingsBatch(ctx.trx, ctx.orgId, project.id, [updated]),
      loadProjectDrawingSummary(ctx.trx, ctx.orgId, project.id),
    ]);

    ctx.audit({
      projectId: project.id,
      drawingId: updated.id,
      drawingNumber: updated.drawing_number,
      previousStatus: existing.status,
      status: updated.status,
      portalVisible: updated.portal_visible,
    });
    await ctx.emit(
      updated.status === 'archived' ? 'projects.drawing.archived' : 'projects.drawing.restored',
      {
        projectId: project.id,
        drawingId: updated.id,
        status: updated.status,
      },
    );

    return { drawing: drawing!, summary };
  },
});

export const projectDrawingDelete = defineCommand({
  name: 'projects.drawing.delete',
  input: zProjectDrawingDeleteInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_drawings', ['org_id', 'project_id', 'id']),
    tableWrite(TABLES, 'ludy_projects', 'project_drawing_revisions', [
      'org_id',
      'project_id',
      'drawing_id',
      'id',
    ]),
    // AFTER DELETE trigger project_drawing_revisions_enqueue_blob_cleanup enqueues mutable revision storage_keys.
    tableWrite(TABLES, 'ludy_projects', 'task_attachment_blob_cleanup', [
      'org_id',
      'storage_key',
      'queued_at',
      'not_before',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectDrawingDeleteResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadDrawingProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_drawings')
      .select(['id', 'drawing_number', 'title'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.drawingId)
      .forUpdate()
      .executeTakeFirst()) as { id: string; drawing_number: string; title: string } | undefined;
    if (!existing) throw drawingNotFound();

    const revisions = (await ctx.trx
      .selectFrom('ludy_projects.project_drawing_revisions')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('drawing_id', '=', existing.id)
      .orderBy('id', 'asc')
      .forUpdate()
      .execute()) as Array<{ id: string; status: ProjectDrawingRevisionStatusContract }>;

    if (revisions.some((r) => r.status === 'approved_ifc' || r.status === 'superseded')) {
      throw new DomainError(
        'PROJECT_DRAWING_HAS_IMMUTABLE_REVISIONS',
        409,
        'Không thể xóa bản vẽ đã có phiên bản phê duyệt thi công (IFC) hoặc đã thay thế; hãy chuyển sang lưu trữ',
      );
    }

    const linkedRfi = await ctx.trx
      .selectFrom('ludy_projects.project_rfi_submittal')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('drawing_id', '=', existing.id)
      .limit(1)
      .executeTakeFirst();
    if (linkedRfi) {
      throw new DomainError(
        'PROJECT_DRAWING_LINKED_TO_RFI',
        409,
        'Không thể xóa bản vẽ đang được liên kết với phiếu RFI hoặc hồ sơ trình duyệt; hãy chuyển sang lưu trữ',
      );
    }

    await ctx.trx
      .deleteFrom('ludy_projects.project_drawings')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .execute();

    const summary = await loadProjectDrawingSummary(ctx.trx, ctx.orgId, project.id);

    ctx.audit({
      projectId: project.id,
      drawingId: existing.id,
      drawingNumber: existing.drawing_number,
      title: auditValue(DRAWING_COLS, 'title', existing.title),
      deletedRevisionCount: revisions.length,
    });
    await ctx.emit('projects.drawing.deleted', {
      projectId: project.id,
      drawingId: existing.id,
    });

    return {
      projectId: project.id,
      drawingId: existing.id,
      deleted: true,
      summary,
    };
  },
});

// ---------------------------------------------------------------------------
// Drawing Revision Commands
// ---------------------------------------------------------------------------

export const projectDrawingRevisionCreate = defineCommand({
  name: 'projects.drawing_revision.create',
  input: zProjectDrawingRevisionCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_drawing_revisions', [
      'org_id',
      'id',
      'project_id',
      'drawing_id',
      'revision_code',
      'status',
      'is_current',
      'storage_key',
      'filename',
      'mime_type',
      'byte_size',
      'sha256',
      'change_summary',
      'review_note',
      'approved_by',
      'approved_at',
      'superseded_at',
      'created_by',
      'created_at',
      'updated_at',
      'client_upload_token',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_drawings', ['updated_at']),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectDrawingRevisionMutateResult> => {
    const userId = userOf(ctx.actor);
    const expectedKey = `projects/${ctx.orgId}/${input.revisionId}`;
    if (input.storageKey !== expectedKey) {
      throw new DomainError('INVALID', 400, 'Khóa lưu trữ tệp phiên bản bản vẽ không hợp lệ');
    }

    const project = await loadDrawingProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const drawingRow = (await ctx.trx
      .selectFrom('ludy_projects.project_drawings')
      .select(DRAWING_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.drawingId)
      .forUpdate()
      .executeTakeFirst()) as RawDrawingRow | undefined;
    if (!drawingRow) throw drawingNotFound();

    if (drawingRow.status === 'archived') {
      throw drawingArchived();
    }

    const countRow = await ctx.trx
      .selectFrom('ludy_projects.project_drawing_revisions')
      .select(({ fn }) => fn.countAll<string>().as('n'))
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('drawing_id', '=', drawingRow.id)
      .executeTakeFirst();
    if (Number(countRow?.n ?? 0) >= PROJECT_DRAWING_REVISIONS_MAX_PER_DRAWING) {
      throw new DomainError(
        'PROJECT_DRAWING_REVISION_LIMIT',
        409,
        `Mỗi bản vẽ chỉ lưu tối đa ${PROJECT_DRAWING_REVISIONS_MAX_PER_DRAWING} phiên bản`,
      );
    }

    let revRow: RawRevisionRow;
    try {
      revRow = (await ctx.trx
        .insertInto('ludy_projects.project_drawing_revisions')
        .values({
          org_id: ctx.orgId,
          id: input.revisionId,
          project_id: project.id,
          drawing_id: drawingRow.id,
          revision_code: input.revisionCode,
          status: input.status,
          is_current: false,
          storage_key: expectedKey,
          filename: input.filename,
          mime_type: input.mimeType,
          byte_size: input.byteSize,
          sha256: input.sha256,
          change_summary: input.changeSummary,
          review_note: input.reviewNote,
          approved_by: null,
          approved_at: null,
          superseded_at: null,
          created_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
          client_upload_token: input.clientUploadToken?.toLowerCase() ?? null,
        })
        .returning(REVISION_SELECT_COLS)
        .executeTakeFirstOrThrow()) as RawRevisionRow;
    } catch (error) {
      if (isPgErrorCode(error, '23505')) {
        const constraint = pgConstraintName(error);
        if (constraint === 'project_drawing_revisions_upload_token_uq') {
          throw new DomainError(
            'PROJECT_DRAWING_REVISION_UPLOAD_TOKEN_TAKEN',
            409,
            'Khóa tải lên phiên bản bản vẽ này đã được sử dụng',
          );
        }
        if (constraint === 'project_drawing_revisions_code_uq') {
          throw new DomainError(
            'PROJECT_DRAWING_REVISION_CODE_TAKEN',
            409,
            'Mã phiên bản này đã tồn tại trên bản vẽ',
          );
        }
        throw new DomainError('CONFLICT', 409, 'Phiên bản bản vẽ đã tồn tại');
      }
      throw error;
    }

    if (input.storageReservationId !== undefined) {
      await ctx.run('kernel.file.upload.release_reservation', {
        reservationId: input.storageReservationId.toLowerCase(),
        sizeBytes: Number(revRow.byte_size),
      });
    }

    const updatedDrawing = (await ctx.trx
      .updateTable('ludy_projects.project_drawings')
      .set({ updated_at: nextMonotonicTimestamp(ctx.now, drawingRow.updated_at) })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', drawingRow.id)
      .returning(DRAWING_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawDrawingRow;

    const [[drawing], profiles, summary] = await Promise.all([
      hydrateDrawingsBatch(ctx.trx, ctx.orgId, project.id, [updatedDrawing]),
      memberProfilesMap(ctx.trx, [userId]),
      loadProjectDrawingSummary(ctx.trx, ctx.orgId, project.id),
    ]);

    ctx.audit({
      projectId: project.id,
      drawingId: drawingRow.id,
      revisionId: revRow.id,
      revisionCode: revRow.revision_code,
      status: revRow.status,
      mimeType: revRow.mime_type,
      byteSize: revRow.byte_size,
      filename: auditValue(REVISION_COLS, 'filename', revRow.filename),
      changeSummary: auditValue(REVISION_COLS, 'change_summary', revRow.change_summary),
    });
    await ctx.emit('projects.drawing_revision.created', {
      projectId: project.id,
      drawingId: drawingRow.id,
      revisionId: revRow.id,
      revisionCode: revRow.revision_code,
      status: revRow.status,
    });

    return {
      drawing: drawing!,
      revision: hydrateRevision(revRow, profiles),
      summary,
    };
  },
});

export const projectDrawingRevisionApproveIfc = defineCommand({
  name: 'projects.drawing_revision.approve_ifc',
  input: zProjectDrawingRevisionApproveIfcInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_drawing_revisions', [
      'status',
      'is_current',
      'review_note',
      'approved_by',
      'approved_at',
      'superseded_at',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_drawings', ['updated_at']),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectDrawingRevisionMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadDrawingProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const drawingRow = (await ctx.trx
      .selectFrom('ludy_projects.project_drawings')
      .select(DRAWING_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.drawingId)
      .forUpdate()
      .executeTakeFirst()) as RawDrawingRow | undefined;
    if (!drawingRow) throw drawingNotFound();

    if (drawingRow.status === 'archived') {
      throw drawingArchived();
    }

    const lockedRevisions = (await ctx.trx
      .selectFrom('ludy_projects.project_drawing_revisions')
      .select(REVISION_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('drawing_id', '=', drawingRow.id)
      .orderBy('id', 'asc')
      .forUpdate()
      .execute()) as RawRevisionRow[];

    const target = lockedRevisions.find((r) => r.id === input.revisionId);
    if (!target) throw revisionNotFound();

    assertExpectedUpdatedAt(target.updated_at, input.expectedUpdatedAt, revisionStale);

    if (target.status === 'approved_ifc' || target.status === 'superseded') {
      throw new DomainError(
        'PROJECT_DRAWING_REVISION_IMMUTABLE',
        409,
        'Chỉ có thể phê duyệt thi công (IFC) từ phiên bản nháp hoặc đang duyệt',
      );
    }

    const supersededIds: string[] = [];
    for (const rev of lockedRevisions) {
      if (rev.id !== target.id && (rev.is_current || rev.status === 'approved_ifc')) {
        await ctx.trx
          .updateTable('ludy_projects.project_drawing_revisions')
          .set({
            status: 'superseded',
            is_current: false,
            superseded_at: ctx.now,
            updated_at: nextMonotonicTimestamp(ctx.now, rev.updated_at),
          })
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', project.id)
          .where('drawing_id', '=', drawingRow.id)
          .where('id', '=', rev.id)
          .execute();
        supersededIds.push(rev.id);
      }
    }

    const approvedRow = (await ctx.trx
      .updateTable('ludy_projects.project_drawing_revisions')
      .set({
        status: 'approved_ifc',
        is_current: true,
        review_note: input.reviewNote ?? target.review_note,
        approved_by: userId,
        approved_at: ctx.now,
        superseded_at: null,
        updated_at: nextMonotonicTimestamp(ctx.now, target.updated_at),
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('drawing_id', '=', drawingRow.id)
      .where('id', '=', target.id)
      .returning(REVISION_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawRevisionRow;

    const updatedDrawing = (await ctx.trx
      .updateTable('ludy_projects.project_drawings')
      .set({ updated_at: nextMonotonicTimestamp(ctx.now, drawingRow.updated_at) })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', drawingRow.id)
      .returning(DRAWING_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawDrawingRow;

    const userIds = new Set<string>([approvedRow.created_by, userId]);
    const [[drawing], profiles, summary] = await Promise.all([
      hydrateDrawingsBatch(ctx.trx, ctx.orgId, project.id, [updatedDrawing]),
      memberProfilesMap(ctx.trx, [...userIds]),
      loadProjectDrawingSummary(ctx.trx, ctx.orgId, project.id),
    ]);

    ctx.audit({
      projectId: project.id,
      drawingId: drawingRow.id,
      revisionId: approvedRow.id,
      revisionCode: approvedRow.revision_code,
      previousStatus: target.status,
      supersededRevisionIds: supersededIds,
      reviewNote: auditValue(REVISION_COLS, 'review_note', approvedRow.review_note),
    });
    await ctx.emit('projects.drawing_revision.approved_ifc', {
      projectId: project.id,
      drawingId: drawingRow.id,
      revisionId: approvedRow.id,
      revisionCode: approvedRow.revision_code,
      supersededRevisionIds: supersededIds,
    });

    return {
      drawing: drawing!,
      revision: hydrateRevision(approvedRow, profiles),
      summary,
    };
  },
});

export const projectDrawingRevisionSupersede = defineCommand({
  name: 'projects.drawing_revision.supersede',
  input: zProjectDrawingRevisionSupersedeInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_drawing_revisions', [
      'status',
      'is_current',
      'superseded_at',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_drawings', ['updated_at']),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectDrawingRevisionMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadDrawingProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const drawingRow = (await ctx.trx
      .selectFrom('ludy_projects.project_drawings')
      .select(DRAWING_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.drawingId)
      .forUpdate()
      .executeTakeFirst()) as RawDrawingRow | undefined;
    if (!drawingRow) throw drawingNotFound();

    if (drawingRow.status === 'archived') {
      throw drawingArchived();
    }

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_drawing_revisions')
      .select(REVISION_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('drawing_id', '=', drawingRow.id)
      .where('id', '=', input.revisionId)
      .forUpdate()
      .executeTakeFirst()) as RawRevisionRow | undefined;
    if (!existing) throw revisionNotFound();

    assertExpectedUpdatedAt(existing.updated_at, input.expectedUpdatedAt, revisionStale);

    if (existing.status === 'superseded') {
      throw new DomainError(
        'PROJECT_DRAWING_REVISION_ALREADY_SUPERSEDED',
        409,
        'Phiên bản bản vẽ này đã được đánh dấu thay thế trước đó',
      );
    }

    const supersededRow = (await ctx.trx
      .updateTable('ludy_projects.project_drawing_revisions')
      .set({
        status: 'superseded',
        is_current: false,
        superseded_at: ctx.now,
        updated_at: nextMonotonicTimestamp(ctx.now, existing.updated_at),
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('drawing_id', '=', drawingRow.id)
      .where('id', '=', existing.id)
      .returning(REVISION_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawRevisionRow;

    const updatedDrawing = (await ctx.trx
      .updateTable('ludy_projects.project_drawings')
      .set({ updated_at: nextMonotonicTimestamp(ctx.now, drawingRow.updated_at) })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', drawingRow.id)
      .returning(DRAWING_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawDrawingRow;

    const userIds = new Set<string>([supersededRow.created_by]);
    if (supersededRow.approved_by) userIds.add(supersededRow.approved_by);

    const [[drawing], profiles, summary] = await Promise.all([
      hydrateDrawingsBatch(ctx.trx, ctx.orgId, project.id, [updatedDrawing]),
      memberProfilesMap(ctx.trx, [...userIds]),
      loadProjectDrawingSummary(ctx.trx, ctx.orgId, project.id),
    ]);

    ctx.audit({
      projectId: project.id,
      drawingId: drawingRow.id,
      revisionId: supersededRow.id,
      revisionCode: supersededRow.revision_code,
      previousStatus: existing.status,
    });
    await ctx.emit('projects.drawing_revision.superseded', {
      projectId: project.id,
      drawingId: drawingRow.id,
      revisionId: supersededRow.id,
      revisionCode: supersededRow.revision_code,
    });

    return {
      drawing: drawing!,
      revision: hydrateRevision(supersededRow, profiles),
      summary,
    };
  },
});

export const projectDrawingRevisionDelete = defineCommand({
  name: 'projects.drawing_revision.delete',
  input: zProjectDrawingRevisionDeleteInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_drawing_revisions', [
      'org_id',
      'project_id',
      'drawing_id',
      'id',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_drawings', ['updated_at']),
    // AFTER DELETE trigger project_drawing_revisions_enqueue_blob_cleanup enqueues the doomed storage_key.
    tableWrite(TABLES, 'ludy_projects', 'task_attachment_blob_cleanup', [
      'org_id',
      'storage_key',
      'queued_at',
      'not_before',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectDrawingRevisionDeleteResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadDrawingProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const drawingRow = (await ctx.trx
      .selectFrom('ludy_projects.project_drawings')
      .select(['id', 'status', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.drawingId)
      .forUpdate()
      .executeTakeFirst()) as
      | { id: string; status: ProjectDrawingStatusContract; updated_at: Date | string }
      | undefined;
    if (!drawingRow) throw drawingNotFound();

    if (drawingRow.status === 'archived') {
      throw drawingArchived();
    }

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_drawing_revisions')
      .select(['id', 'revision_code', 'status', 'filename'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('drawing_id', '=', drawingRow.id)
      .where('id', '=', input.revisionId)
      .forUpdate()
      .executeTakeFirst()) as
      | {
          id: string;
          revision_code: string;
          status: ProjectDrawingRevisionStatusContract;
          filename: string;
        }
      | undefined;
    if (!existing) throw revisionNotFound();

    if (existing.status === 'approved_ifc' || existing.status === 'superseded') {
      throw new DomainError(
        'PROJECT_DRAWING_REVISION_IMMUTABLE',
        409,
        'Không thể xóa phiên bản bản vẽ đã phê duyệt thi công (IFC) hoặc đã thay thế',
      );
    }

    await ctx.trx
      .deleteFrom('ludy_projects.project_drawing_revisions')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('drawing_id', '=', drawingRow.id)
      .where('id', '=', existing.id)
      .execute();

    await ctx.trx
      .updateTable('ludy_projects.project_drawings')
      .set({ updated_at: nextMonotonicTimestamp(ctx.now, drawingRow.updated_at) })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', drawingRow.id)
      .execute();

    const summary = await loadProjectDrawingSummary(ctx.trx, ctx.orgId, project.id);

    ctx.audit({
      projectId: project.id,
      drawingId: drawingRow.id,
      revisionId: existing.id,
      revisionCode: existing.revision_code,
      filename: auditValue(REVISION_COLS, 'filename', existing.filename),
      deleted: true,
    });
    await ctx.emit('projects.drawing_revision.deleted', {
      projectId: project.id,
      drawingId: drawingRow.id,
      revisionId: existing.id,
    });

    return {
      projectId: project.id,
      drawingId: drawingRow.id,
      revisionId: existing.id,
      deleted: true,
      summary,
    };
  },
});

export const projectDrawingCommands = [
  projectDrawingCreate,
  projectDrawingUpdate,
  projectDrawingArchive,
  projectDrawingDelete,
  projectDrawingRevisionCreate,
  projectDrawingRevisionApproveIfc,
  projectDrawingRevisionSupersede,
  projectDrawingRevisionDelete,
] as const;

export const projectDrawingQueries = [
  projectDrawingList,
  projectDrawingGet,
  projectDrawingRevisionList,
  projectDrawingRevisionDownloadMeta,
  projectDrawingRevisionFindByUploadToken,
] as const;
