// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 39B Slice 1 (#12328): Daily Site Logs & Field Progress Reports,
// Before/After Photo Attachments, and Summary Queries.
// Every state write runs through Runtime.execute() with canonical lock order
// (project -> project_site_log -> project_site_log_photo) and strict internal vs.
// client-portal visibility enforcement.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  PROJECT_SITE_LOG_PHOTO_CAPTION_MAX,
  PROJECT_SITE_LOG_PHOTO_FILENAME_MAX,
  PROJECT_SITE_LOG_PHOTO_MAX_BYTES,
  PROJECT_SITE_LOG_PHOTOS_MAX_PER_LOG,
  auditValue,
  tableWrite,
  zId,
  zProjectSiteLogCreateInput,
  zProjectSiteLogDeleteInput,
  zProjectSiteLogGetInput,
  zProjectSiteLogListInput,
  zProjectSiteLogPhotoAllowedMime,
  zProjectSiteLogPhotoDeleteInput,
  zProjectSiteLogPhotoKind,
  zProjectSiteLogPhotoUpdateInput,
  zProjectSiteLogPublishInput,
  zProjectSiteLogUpdateInput,
  type ProjectSiteLogDeleteResult,
  type ProjectSiteLogDetail,
  type ProjectSiteLogItem,
  type ProjectSiteLogListResult,
  type ProjectSiteLogMutateResult,
  type ProjectSiteLogPhotoAllowedMime,
  type ProjectSiteLogPhotoDeleteResult,
  type ProjectSiteLogPhotoItem,
  type ProjectSiteLogPhotoKind,
  type ProjectSiteLogPhotoMutateResult,
  type ProjectSiteLogPhotoUploadResult,
  type ProjectSiteLogStatus,
  type ProjectSiteLogSummary,
  type ProjectSiteLogWeather,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext } from '@ludy/kernel-runtime';
import { toDateString, toIso } from './expenses.ts';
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
const SITE_LOG_COLS = TABLES.ludy_projects.project_site_log;
const PHOTO_COLS = TABLES.ludy_projects.project_site_log_photo;

const projectTarget = (input: { projectId: string }) => ({ type: 'projects.project', id: input.projectId });

const siteLogNotFound = () =>
  new DomainError('PROJECT_SITE_LOG_NOT_FOUND', 404, 'Không tìm thấy nhật ký công trường này trong dự án');

const siteLogPhotoNotFound = () =>
  new DomainError('PROJECT_SITE_LOG_PHOTO_NOT_FOUND', 404, 'Không tìm thấy ảnh nhật ký công trường này');

const siteLogDateExists = () =>
  new DomainError('PROJECT_SITE_LOG_DATE_EXISTS', 409, 'Dự án đã có nhật ký công trường cho ngày này');

async function assertSiteLogNotLockedByApprovedSubcontractCert(
  trx: Trx,
  orgId: string,
  projectId: string,
  siteLogId: string,
): Promise<void> {
  const approvedLinkedCert = await trx
    .selectFrom('ludy_projects.project_subcontract_cert')
    .select('id')
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .where('site_log_id', '=', siteLogId)
    .where('status', '=', 'approved')
    .limit(1)
    .executeTakeFirst();
  if (approvedLinkedCert) {
    throw new DomainError(
      'PROJECT_SITE_LOG_LINKED_SUBCONTRACT_CERT',
      409,
      'Không thể chỉnh sửa hoặc xóa nhật ký công trường đã được gắn làm hồ sơ nghiệm thu cho biên bản thầu phụ đã phê duyệt',
    );
  }
}

async function invalidatePendingSubcontractCertsForSiteLog(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now' | 'role'>,
  project: Pick<ProjectRow, 'id' | 'owner_user_id'>,
  userId: string,
  siteLogId: string,
): Promise<void> {
  // Plain SELECT first (no FOR UPDATE) so non-manager members still detect linked pending certs
  // under project_subcontract_cert's RESTRICTIVE FOR UPDATE RLS policy and receive 403 FORBIDDEN.
  const pendingCert = await ctx.trx
    .selectFrom('ludy_projects.project_subcontract_cert')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('project_id', '=', project.id)
    .where('site_log_id', '=', siteLogId)
    .where('status', 'in', ['draft', 'submitted'])
    .limit(1)
    .executeTakeFirst();
  if (!pendingCert) return;

  assertCanManage(ctx, project, userId);

  await sql`
    WITH locked AS MATERIALIZED (
      SELECT c.id
      FROM ludy_projects.project_subcontract_cert c
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND c.project_id = ${project.id}::uuid
        AND c.site_log_id = ${siteLogId}::uuid
        AND c.status IN ('draft', 'submitted')
      ORDER BY c.id ASC
      FOR UPDATE
    )
    UPDATE ludy_projects.project_subcontract_cert c
    SET updated_at = GREATEST(c.updated_at + interval '1 millisecond', ${ctx.now}::timestamptz)
    FROM locked
    WHERE c.org_id = ${ctx.orgId}::uuid
      AND c.project_id = ${project.id}::uuid
      AND c.id = locked.id`.execute(ctx.trx);
}

async function assertSiteLogNotLockedByApprovedMaterialReceipt(
  trx: Trx,
  orgId: string,
  projectId: string,
  siteLogId: string,
): Promise<void> {
  const approvedLinkedReceipt = await trx
    .selectFrom('ludy_projects.project_material_receipt')
    .select('id')
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .where('site_log_id', '=', siteLogId)
    .where('status', '=', 'approved')
    .limit(1)
    .executeTakeFirst();
  if (approvedLinkedReceipt) {
    throw new DomainError(
      'PROJECT_SITE_LOG_LOCKED_BY_APPROVED_MATERIAL_RECEIPT',
      409,
      'Không thể chỉnh sửa hoặc xóa nhật ký công trường đã được gắn làm chứng từ cho phiếu nhập vật tư đã phê duyệt',
    );
  }
}

async function invalidatePendingMaterialReceiptsForSiteLog(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now' | 'role'>,
  project: Pick<ProjectRow, 'id' | 'owner_user_id'>,
  userId: string,
  siteLogId: string,
): Promise<void> {
  // Plain SELECT first (no FOR UPDATE) so non-manager members still detect linked pending receipts
  // under project_material_receipt's RESTRICTIVE FOR UPDATE RLS policy and receive 403 FORBIDDEN.
  const pendingReceipt = await ctx.trx
    .selectFrom('ludy_projects.project_material_receipt')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('project_id', '=', project.id)
    .where('site_log_id', '=', siteLogId)
    .where('status', 'in', ['draft', 'submitted'])
    .limit(1)
    .executeTakeFirst();
  if (!pendingReceipt) return;

  assertCanManage(ctx, project, userId);

  await sql`
    WITH locked AS MATERIALIZED (
      SELECT r.id
      FROM ludy_projects.project_material_receipt r
      WHERE r.org_id = ${ctx.orgId}::uuid
        AND r.project_id = ${project.id}::uuid
        AND r.site_log_id = ${siteLogId}::uuid
        AND r.status IN ('draft', 'submitted')
      ORDER BY r.id ASC
      FOR UPDATE
    )
    UPDATE ludy_projects.project_material_receipt r
    SET updated_at = GREATEST(r.updated_at + interval '1 millisecond', ${ctx.now}::timestamptz)
    FROM locked
    WHERE r.org_id = ${ctx.orgId}::uuid
      AND r.project_id = ${project.id}::uuid
      AND r.id = locked.id`.execute(ctx.trx);
}

export interface ProjectSiteLogPhotoDownloadMeta {
  photoId: string;
  projectId: string;
  siteLogId: string;
  filename: string;
  contentType: ProjectSiteLogPhotoAllowedMime;
  sizeBytes: number;
  sha256: string;
  storageKey: string;
}

interface RawSiteLogRow {
  id: string;
  project_id: string;
  log_date: Date | string;
  title: string;
  summary: string;
  weather: ProjectSiteLogWeather;
  crew_count: number;
  work_completed: string;
  blockers: string;
  safety_notes: string;
  status: ProjectSiteLogStatus;
  portal_visible: boolean;
  published_at: Date | string | null;
  created_by: string;
  created_at: Date | string;
  updated_at: Date | string;
}

interface RawSiteLogPhotoRow {
  id: string;
  project_id: string;
  site_log_id: string;
  photo_kind: ProjectSiteLogPhotoKind;
  caption: string;
  sort_order: number;
  filename: string;
  content_type: ProjectSiteLogPhotoAllowedMime;
  size_bytes: string | number;
  sha256: string;
  storage_key: string;
  portal_visible: boolean;
  uploaded_by: string;
  created_at: Date | string;
}

const SITE_LOG_SELECT_COLS = [
  'id',
  'project_id',
  'log_date',
  'title',
  'summary',
  'weather',
  'crew_count',
  'work_completed',
  'blockers',
  'safety_notes',
  'status',
  'portal_visible',
  'published_at',
  'created_by',
  'created_at',
  'updated_at',
] as const;

const PHOTO_SELECT_COLS = [
  'id',
  'project_id',
  'site_log_id',
  'photo_kind',
  'caption',
  'sort_order',
  'filename',
  'content_type',
  'size_bytes',
  'sha256',
  'storage_key',
  'portal_visible',
  'uploaded_by',
  'created_at',
] as const;

function nextSiteLogUpdatedAt(now: Date, previous: Date | string): Date {
  const prevMs = previous instanceof Date ? previous.getTime() : Date.parse(previous);
  return new Date(Math.max(now.getTime(), (Number.isFinite(prevMs) ? prevMs : 0) + 1));
}

function isPgUniqueDateViolation(err: unknown): boolean {
  const candidates: unknown[] = [err];
  if (err && typeof err === 'object' && 'cause' in err) {
    candidates.push((err as { cause?: unknown }).cause);
  }
  for (const c of candidates) {
    if (!c || typeof c !== 'object') continue;
    const code = 'code' in c ? (c as { code?: unknown }).code : undefined;
    const constraint = 'constraint' in c ? (c as { constraint?: unknown }).constraint : undefined;
    if (code === '23505' && (constraint === 'project_site_log_date_uq' || constraint === undefined)) {
      return true;
    }
  }
  return false;
}

function hydratePhoto(
  row: RawSiteLogPhotoRow,
  profiles: ReadonlyMap<string, MemberProfile>,
): ProjectSiteLogPhotoItem {
  return {
    id: row.id,
    projectId: row.project_id,
    siteLogId: row.site_log_id,
    photoKind: row.photo_kind,
    caption: row.caption,
    sortOrder: Number(row.sort_order),
    filename: row.filename,
    contentType: row.content_type,
    sizeBytes: Number(row.size_bytes),
    sha256: row.sha256,
    portalVisible: Boolean(row.portal_visible),
    uploadedBy: row.uploaded_by,
    uploadedByName: ownerDisplayName(profiles, row.uploaded_by),
    createdAt: toIso(row.created_at),
  };
}

function hydrateSiteLog(
  row: RawSiteLogRow,
  photos: RawSiteLogPhotoRow[],
  profiles: ReadonlyMap<string, MemberProfile>,
): ProjectSiteLogItem {
  return {
    id: row.id,
    projectId: row.project_id,
    logDate: toDateString(row.log_date),
    title: row.title,
    summary: row.summary,
    weather: row.weather,
    crewCount: Number(row.crew_count),
    workCompleted: row.work_completed,
    blockers: row.blockers,
    safetyNotes: row.safety_notes,
    status: row.status,
    portalVisible: Boolean(row.portal_visible),
    publishedAt: row.published_at !== null ? toIso(row.published_at) : null,
    createdBy: row.created_by,
    createdByName: ownerDisplayName(profiles, row.created_by),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    photos: photos.map((p) => hydratePhoto(p, profiles)),
  };
}

async function loadPhotosByLogIds(
  trx: Trx,
  orgId: string,
  projectId: string,
  siteLogIds: readonly string[],
): Promise<Map<string, RawSiteLogPhotoRow[]>> {
  const result = new Map<string, RawSiteLogPhotoRow[]>();
  if (siteLogIds.length === 0) return result;
  const rows = (await trx
    .selectFrom('ludy_projects.project_site_log_photo')
    .select(PHOTO_SELECT_COLS)
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .where('site_log_id', 'in', [...siteLogIds])
    .orderBy('sort_order', 'asc')
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .execute()) as RawSiteLogPhotoRow[];
  for (const r of rows) {
    const bucket = result.get(r.site_log_id);
    if (bucket) {
      bucket.push(r);
    } else {
      result.set(r.site_log_id, [r]);
    }
  }
  return result;
}

export async function loadProjectSiteLogSummary(
  trx: Trx,
  orgId: string,
  projectId: string,
): Promise<ProjectSiteLogSummary> {
  const [{ rows: logRows }, { rows: photoRows }] = await Promise.all([
    sql<{
      total_logs: number;
      published_cnt: number;
      portal_visible_cnt: number;
    }>`
      SELECT
        pg_catalog.count(*)::int AS total_logs,
        pg_catalog.count(*) FILTER (WHERE sl.status = 'published')::int AS published_cnt,
        pg_catalog.count(*) FILTER (WHERE sl.status = 'published' AND sl.portal_visible = true)::int AS portal_visible_cnt
      FROM ludy_projects.project_site_log sl
      WHERE sl.org_id = ${orgId}::uuid
        AND sl.project_id = ${projectId}::uuid`.execute(trx),
    sql<{
      photo_cnt: number;
      before_cnt: number;
      after_cnt: number;
    }>`
      SELECT
        pg_catalog.count(*)::int AS photo_cnt,
        pg_catalog.count(*) FILTER (WHERE ph.photo_kind = 'before')::int AS before_cnt,
        pg_catalog.count(*) FILTER (WHERE ph.photo_kind = 'after')::int AS after_cnt
      FROM ludy_projects.project_site_log_photo ph
      WHERE ph.org_id = ${orgId}::uuid
        AND ph.project_id = ${projectId}::uuid`.execute(trx),
  ]);
  const l = logRows[0];
  const p = photoRows[0];
  return {
    totalLogs: Number(l?.total_logs ?? 0),
    publishedCount: Number(l?.published_cnt ?? 0),
    portalVisibleCount: Number(l?.portal_visible_cnt ?? 0),
    photoCount: Number(p?.photo_cnt ?? 0),
    beforeCount: Number(p?.before_cnt ?? 0),
    afterCount: Number(p?.after_cnt ?? 0),
  };
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export const projectSiteLogList = defineQuery({
  name: 'projects.site_log.list',
  input: zProjectSiteLogListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectSiteLogListResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    const canManage = canManageProject(ctx.role, userId, project.owner_user_id);

    if (input.fromDate !== undefined && input.toDate !== undefined && input.fromDate > input.toDate) {
      throw new DomainError('VALIDATION', 422, 'Ngày bắt đầu phải trước hoặc bằng ngày kết thúc');
    }

    let rowsQ = ctx.trx
      .selectFrom('ludy_projects.project_site_log')
      .select(SITE_LOG_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id);

    if (input.status !== undefined) {
      rowsQ = rowsQ.where('status', '=', input.status);
    }
    if (input.portalVisible !== undefined) {
      rowsQ = rowsQ.where('portal_visible', '=', input.portalVisible);
    }
    if (input.fromDate !== undefined) {
      rowsQ = rowsQ.where('log_date', '>=', input.fromDate);
    }
    if (input.toDate !== undefined) {
      rowsQ = rowsQ.where('log_date', '<=', input.toDate);
    }

    const [rawLogs, summary] = await Promise.all([
      rowsQ
        .orderBy('log_date', 'desc')
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(input.limit)
        .execute() as Promise<RawSiteLogRow[]>,
      loadProjectSiteLogSummary(ctx.trx, ctx.orgId, project.id),
    ]);

    const logIds = rawLogs.map((r) => r.id);
    const photosByLog = await loadPhotosByLogIds(ctx.trx, ctx.orgId, project.id, logIds);

    const userIds = new Set<string>();
    for (const log of rawLogs) {
      userIds.add(log.created_by);
      for (const ph of photosByLog.get(log.id) ?? []) {
        userIds.add(ph.uploaded_by);
      }
    }
    const profiles = await memberProfilesMap(ctx.trx, [...userIds]);

    return {
      projectId: project.id,
      items: rawLogs.map((r) => hydrateSiteLog(r, photosByLog.get(r.id) ?? [], profiles)),
      summary,
      canManage,
    };
  },
});

export const projectSiteLogGet = defineQuery({
  name: 'projects.site_log.get',
  input: zProjectSiteLogGetInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectSiteLogDetail> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    const canManage = canManageProject(ctx.role, userId, project.owner_user_id);

    const row = (await ctx.trx
      .selectFrom('ludy_projects.project_site_log')
      .select(SITE_LOG_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.siteLogId)
      .executeTakeFirst()) as RawSiteLogRow | undefined;
    if (!row) throw siteLogNotFound();

    const photosByLog = await loadPhotosByLogIds(ctx.trx, ctx.orgId, project.id, [row.id]);
    const photos = photosByLog.get(row.id) ?? [];
    const userIds = [row.created_by, ...photos.map((p) => p.uploaded_by)];
    const profiles = await memberProfilesMap(ctx.trx, userIds);

    const canEdit =
      project.status !== 'archived' && (canManage || (ctx.role !== 'viewer' && row.status === 'draft'));

    return {
      siteLog: hydrateSiteLog(row, photos, profiles),
      canEdit,
      canManage,
    };
  },
});

const zProjectSiteLogPhotoDownloadMetaInput = z.strictObject({
  photoId: zId,
});

export const projectSiteLogPhotoDownloadMeta = defineQuery({
  name: 'projects.site_log.photo_download_meta',
  input: zProjectSiteLogPhotoDownloadMetaInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectSiteLogPhotoDownloadMeta> => {
    userOf(ctx.actor);
    const row = (await ctx.trx
      .selectFrom('ludy_projects.project_site_log_photo')
      .select([
        'id',
        'project_id',
        'site_log_id',
        'filename',
        'content_type',
        'size_bytes',
        'sha256',
        'storage_key',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.photoId)
      .executeTakeFirst()) as
      | {
          id: string;
          project_id: string;
          site_log_id: string;
          filename: string;
          content_type: ProjectSiteLogPhotoAllowedMime;
          size_bytes: string | number;
          sha256: string;
          storage_key: string;
        }
      | undefined;
    if (!row) throw siteLogPhotoNotFound();

    // Ensure caller can view the parent project (enforces non-template and visibility).
    await loadProject(ctx.trx, ctx.orgId, row.project_id, false);

    return {
      photoId: row.id,
      projectId: row.project_id,
      siteLogId: row.site_log_id,
      filename: row.filename,
      contentType: row.content_type,
      sizeBytes: Number(row.size_bytes),
      sha256: row.sha256,
      storageKey: row.storage_key,
    };
  },
});

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export const projectSiteLogCreate = defineCommand({
  name: 'projects.site_log.create',
  input: zProjectSiteLogCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_site_log', [
      'org_id',
      'id',
      'project_id',
      'log_date',
      'title',
      'summary',
      'weather',
      'crew_count',
      'work_completed',
      'blockers',
      'safety_notes',
      'status',
      'portal_visible',
      'published_at',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectSiteLogMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);

    if (input.status === 'draft' && input.portalVisible) {
      throw new DomainError(
        'VALIDATION',
        422,
        'Không thể bật hiển thị cổng khách hàng khi nhật ký công trường ở trạng thái nháp',
      );
    }
    if (input.status === 'published' || input.portalVisible) {
      assertCanManage(ctx, project, userId);
    }

    const lockKey = `projects.site_log.date:${ctx.orgId}:${project.id}`;
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${lockKey}, 0))`.execute(ctx.trx);

    const conflict = await ctx.trx
      .selectFrom('ludy_projects.project_site_log')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('log_date', '=', input.logDate)
      .executeTakeFirst();
    if (conflict) throw siteLogDateExists();

    let inserted: RawSiteLogRow;
    try {
      inserted = (await ctx.trx
        .insertInto('ludy_projects.project_site_log')
        .values({
          org_id: ctx.orgId,
          project_id: project.id,
          log_date: input.logDate,
          title: input.title,
          summary: input.summary,
          weather: input.weather,
          crew_count: input.crewCount,
          work_completed: input.workCompleted,
          blockers: input.blockers,
          safety_notes: input.safetyNotes,
          status: input.status,
          portal_visible: input.portalVisible,
          published_at: input.status === 'published' ? ctx.now : null,
          created_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning(SITE_LOG_SELECT_COLS)
        .executeTakeFirstOrThrow()) as RawSiteLogRow;
    } catch (err) {
      if (isPgUniqueDateViolation(err)) throw siteLogDateExists();
      throw err;
    }

    const [profiles, summary] = await Promise.all([
      memberProfilesMap(ctx.trx, [userId]),
      loadProjectSiteLogSummary(ctx.trx, ctx.orgId, project.id),
    ]);

    ctx.audit({
      projectId: project.id,
      siteLogId: inserted.id,
      logDate: toDateString(inserted.log_date),
      title: auditValue(SITE_LOG_COLS, 'title', inserted.title),
      status: inserted.status,
      portalVisible: inserted.portal_visible,
    });
    await ctx.emit('projects.site_log.created', {
      projectId: project.id,
      siteLogId: inserted.id,
      logDate: toDateString(inserted.log_date),
      status: inserted.status,
    });

    return {
      siteLog: hydrateSiteLog(inserted, [], profiles),
      summary,
    };
  },
});

export const projectSiteLogUpdate = defineCommand({
  name: 'projects.site_log.update',
  input: zProjectSiteLogUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_site_log', [
      'log_date',
      'title',
      'summary',
      'weather',
      'crew_count',
      'work_completed',
      'blockers',
      'safety_notes',
      'portal_visible',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_subcontract_cert', ['updated_at']),
    tableWrite(TABLES, 'ludy_projects', 'project_material_receipt', ['updated_at']),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectSiteLogMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);

    const lockKey = `projects.site_log.date:${ctx.orgId}:${project.id}`;
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${lockKey}, 0))`.execute(ctx.trx);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_site_log')
      .select(SITE_LOG_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.siteLogId)
      .forUpdate()
      .executeTakeFirst()) as RawSiteLogRow | undefined;
    if (!existing) throw siteLogNotFound();

    if (existing.status === 'draft' && input.portalVisible === true) {
      throw new DomainError(
        'VALIDATION',
        422,
        'Không thể bật hiển thị cổng khách hàng khi nhật ký công trường ở trạng thái nháp',
      );
    }
    if (
      existing.status === 'published' ||
      existing.portal_visible ||
      input.portalVisible !== undefined
    ) {
      assertCanManage(ctx, project, userId);
    }

    await assertSiteLogNotLockedByApprovedSubcontractCert(ctx.trx, ctx.orgId, project.id, existing.id);
    await assertSiteLogNotLockedByApprovedMaterialReceipt(ctx.trx, ctx.orgId, project.id, existing.id);
    await invalidatePendingSubcontractCertsForSiteLog(ctx, project, userId, existing.id);
    await invalidatePendingMaterialReceiptsForSiteLog(ctx, project, userId, existing.id);

    const existingDate = toDateString(existing.log_date);
    if (input.logDate !== undefined && input.logDate !== existingDate) {
      const conflict = await ctx.trx
        .selectFrom('ludy_projects.project_site_log')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('log_date', '=', input.logDate)
        .where('id', '!=', existing.id)
        .executeTakeFirst();
      if (conflict) throw siteLogDateExists();
    }

    let updated: RawSiteLogRow;
    try {
      updated = (await ctx.trx
        .updateTable('ludy_projects.project_site_log')
        .set({
          ...(input.logDate !== undefined ? { log_date: input.logDate } : {}),
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.summary !== undefined ? { summary: input.summary } : {}),
          ...(input.weather !== undefined ? { weather: input.weather } : {}),
          ...(input.crewCount !== undefined ? { crew_count: input.crewCount } : {}),
          ...(input.workCompleted !== undefined ? { work_completed: input.workCompleted } : {}),
          ...(input.blockers !== undefined ? { blockers: input.blockers } : {}),
          ...(input.safetyNotes !== undefined ? { safety_notes: input.safetyNotes } : {}),
          ...(input.portalVisible !== undefined ? { portal_visible: input.portalVisible } : {}),
          updated_at: nextSiteLogUpdatedAt(ctx.now, existing.updated_at),
        })
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', existing.id)
        .returning(SITE_LOG_SELECT_COLS)
        .executeTakeFirstOrThrow()) as RawSiteLogRow;
    } catch (err) {
      if (isPgUniqueDateViolation(err)) throw siteLogDateExists();
      throw err;
    }

    const [photosByLog, summary] = await Promise.all([
      loadPhotosByLogIds(ctx.trx, ctx.orgId, project.id, [updated.id]),
      loadProjectSiteLogSummary(ctx.trx, ctx.orgId, project.id),
    ]);
    const photos = photosByLog.get(updated.id) ?? [];
    const profiles = await memberProfilesMap(ctx.trx, [
      updated.created_by,
      ...photos.map((p) => p.uploaded_by),
    ]);

    ctx.audit({
      projectId: project.id,
      siteLogId: updated.id,
      logDate: toDateString(updated.log_date),
      title: auditValue(SITE_LOG_COLS, 'title', updated.title),
      status: updated.status,
      portalVisible: updated.portal_visible,
    });
    await ctx.emit('projects.site_log.updated', {
      projectId: project.id,
      siteLogId: updated.id,
      logDate: toDateString(updated.log_date),
      status: updated.status,
    });

    return {
      siteLog: hydrateSiteLog(updated, photos, profiles),
      summary,
    };
  },
});

export const projectSiteLogPublish = defineCommand({
  name: 'projects.site_log.publish',
  input: zProjectSiteLogPublishInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_site_log', [
      'status',
      'portal_visible',
      'published_at',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_subcontract_cert', ['updated_at']),
    tableWrite(TABLES, 'ludy_projects', 'project_material_receipt', ['updated_at']),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectSiteLogMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);
    assertCanManage(ctx, project, userId);

    if (input.status === 'draft' && input.portalVisible === true) {
      throw new DomainError(
        'VALIDATION',
        422,
        'Không thể bật hiển thị cổng khách hàng khi chuyển nhật ký công trường về trạng thái nháp',
      );
    }

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_site_log')
      .select(SITE_LOG_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.siteLogId)
      .forUpdate()
      .executeTakeFirst()) as RawSiteLogRow | undefined;
    if (!existing) throw siteLogNotFound();

    // Prevent publishing a draft modified after the manager reviewed it (stale TOCTOU guard).
    if (
      (existing.status !== 'published' && input.status === 'published' && input.expectedUpdatedAt !== toIso(existing.updated_at)) ||
      (input.expectedUpdatedAt !== undefined && input.expectedUpdatedAt !== toIso(existing.updated_at))
    ) {
      throw new DomainError(
        'CONFLICT',
        409,
        'Nhật ký công trường đã được chỉnh sửa sau khi bạn mở; vui lòng tải lại và kiểm tra trước khi phát hành',
      );
    }

    await assertSiteLogNotLockedByApprovedMaterialReceipt(ctx.trx, ctx.orgId, project.id, existing.id);
    await invalidatePendingSubcontractCertsForSiteLog(ctx, project, userId, existing.id);
    await invalidatePendingMaterialReceiptsForSiteLog(ctx, project, userId, existing.id);

    const nextPortalVisible =
      input.status === 'draft'
        ? false
        : input.portalVisible !== undefined
          ? input.portalVisible
          : existing.portal_visible;
    const nextPublishedAt =
      input.status === 'published'
        ? existing.published_at ?? ctx.now
        : null;

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_site_log')
      .set({
        status: input.status,
        portal_visible: nextPortalVisible,
        published_at: nextPublishedAt,
        updated_at: nextSiteLogUpdatedAt(ctx.now, existing.updated_at),
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning(SITE_LOG_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawSiteLogRow;

    const [photosByLog, summary] = await Promise.all([
      loadPhotosByLogIds(ctx.trx, ctx.orgId, project.id, [updated.id]),
      loadProjectSiteLogSummary(ctx.trx, ctx.orgId, project.id),
    ]);
    const photos = photosByLog.get(updated.id) ?? [];
    const profiles = await memberProfilesMap(ctx.trx, [
      updated.created_by,
      ...photos.map((p) => p.uploaded_by),
    ]);

    ctx.audit({
      projectId: project.id,
      siteLogId: updated.id,
      logDate: toDateString(updated.log_date),
      previousStatus: existing.status,
      status: updated.status,
      portalVisible: updated.portal_visible,
    });
    await ctx.emit('projects.site_log.published', {
      projectId: project.id,
      siteLogId: updated.id,
      status: updated.status,
      portalVisible: updated.portal_visible,
    });

    return {
      siteLog: hydrateSiteLog(updated, photos, profiles),
      summary,
    };
  },
});

export const projectSiteLogDelete = defineCommand({
  name: 'projects.site_log.delete',
  input: zProjectSiteLogDeleteInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_site_log', ['org_id', 'project_id', 'id']),
    tableWrite(TABLES, 'ludy_projects', 'project_site_log_photo', ['org_id', 'project_id', 'site_log_id', 'id']),
    tableWrite(TABLES, 'ludy_projects', 'project_subcontract_cert', ['site_log_id', 'updated_at']),
    tableWrite(TABLES, 'ludy_projects', 'project_material_receipt', ['site_log_id', 'updated_at']),
    // AFTER DELETE trigger project_site_log_photo_enqueue_blob_cleanup enqueues doomed storage keys.
    tableWrite(TABLES, 'ludy_projects', 'task_attachment_blob_cleanup', [
      'org_id',
      'storage_key',
      'queued_at',
      'not_before',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectSiteLogDeleteResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_site_log')
      .select(['id', 'log_date', 'title', 'status', 'portal_visible', 'created_by'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.siteLogId)
      .forUpdate()
      .executeTakeFirst()) as
      | {
          id: string;
          log_date: Date | string;
          title: string;
          status: ProjectSiteLogStatus;
          portal_visible: boolean;
          created_by: string;
        }
      | undefined;
    if (!existing) throw siteLogNotFound();

    if (
      existing.status === 'published' ||
      existing.portal_visible ||
      existing.created_by !== userId
    ) {
      assertCanManage(ctx, project, userId);
    }

    const photos = await ctx.trx
      .selectFrom('ludy_projects.project_site_log_photo')
      .select(['id', 'storage_key', 'uploaded_by', 'portal_visible'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('site_log_id', '=', existing.id)
      .forUpdate()
      .execute();
    if (photos.some((p) => p.uploaded_by !== userId || p.portal_visible)) {
      assertCanManage(ctx, project, userId);
    }

    await assertSiteLogNotLockedByApprovedSubcontractCert(ctx.trx, ctx.orgId, project.id, existing.id);
    await assertSiteLogNotLockedByApprovedMaterialReceipt(ctx.trx, ctx.orgId, project.id, existing.id);
    await invalidatePendingSubcontractCertsForSiteLog(ctx, project, userId, existing.id);
    await invalidatePendingMaterialReceiptsForSiteLog(ctx, project, userId, existing.id);

    const storageKeys = photos.map((p) => p.storage_key);

    await ctx.trx
      .deleteFrom('ludy_projects.project_site_log')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .execute();

    const summary = await loadProjectSiteLogSummary(ctx.trx, ctx.orgId, project.id);

    ctx.audit({
      projectId: project.id,
      siteLogId: existing.id,
      logDate: toDateString(existing.log_date),
      title: auditValue(SITE_LOG_COLS, 'title', existing.title),
      photoCount: storageKeys.length,
    });
    await ctx.emit('projects.site_log.deleted', {
      projectId: project.id,
      siteLogId: existing.id,
    });

    return {
      projectId: project.id,
      siteLogId: existing.id,
      deleted: true,
      storageKeys,
      summary,
    };
  },
});

const noNul = (s: string) => !s.includes('\u0000');

const zProjectSiteLogPhotoAttachInput = z.strictObject({
  photoId: zId,
  projectId: zId,
  siteLogId: zId,
  photoKind: zProjectSiteLogPhotoKind.default('progress'),
  caption: z.string().trim().max(PROJECT_SITE_LOG_PHOTO_CAPTION_MAX).refine(noNul, 'NUL is not allowed').default(''),
  sortOrder: z.number().int().min(0).max(10_000).default(0),
  filename: z.string().trim().min(1).max(PROJECT_SITE_LOG_PHOTO_FILENAME_MAX).refine(noNul, 'NUL is not allowed'),
  contentType: zProjectSiteLogPhotoAllowedMime,
  sizeBytes: z.number().int().min(1).max(PROJECT_SITE_LOG_PHOTO_MAX_BYTES),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  storageKey: z.string().regex(/^projects\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/),
  portalVisible: z.boolean().default(false),
  storageReservationId: zId.optional(),
});

export const projectSiteLogPhotoAttach = defineCommand({
  name: 'projects.site_log.photo_attach',
  input: zProjectSiteLogPhotoAttachInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_site_log_photo', [
      'org_id',
      'id',
      'project_id',
      'site_log_id',
      'photo_kind',
      'caption',
      'sort_order',
      'filename',
      'content_type',
      'size_bytes',
      'sha256',
      'storage_key',
      'portal_visible',
      'uploaded_by',
      'created_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_site_log', ['updated_at']),
    tableWrite(TABLES, 'ludy_projects', 'project_subcontract_cert', ['updated_at']),
    tableWrite(TABLES, 'ludy_projects', 'project_material_receipt', ['updated_at']),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectSiteLogPhotoUploadResult> => {
    const userId = userOf(ctx.actor);
    const expectedKey = `projects/${ctx.orgId}/${input.photoId}`;
    if (input.storageKey !== expectedKey) {
      throw new DomainError('INVALID', 400, 'Khóa lưu trữ ảnh nhật ký công trường không hợp lệ');
    }

    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);

    const siteLog = (await ctx.trx
      .selectFrom('ludy_projects.project_site_log')
      .select(['id', 'status', 'portal_visible', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.siteLogId)
      .forUpdate()
      .executeTakeFirst()) as
      | { id: string; status: ProjectSiteLogStatus; portal_visible: boolean; updated_at: Date | string }
      | undefined;
    if (!siteLog) throw siteLogNotFound();

    if (input.portalVisible || siteLog.status === 'published' || siteLog.portal_visible) {
      assertCanManage(ctx, project, userId);
    }

    await assertSiteLogNotLockedByApprovedSubcontractCert(ctx.trx, ctx.orgId, project.id, siteLog.id);
    await assertSiteLogNotLockedByApprovedMaterialReceipt(ctx.trx, ctx.orgId, project.id, siteLog.id);
    await invalidatePendingSubcontractCertsForSiteLog(ctx, project, userId, siteLog.id);
    await invalidatePendingMaterialReceiptsForSiteLog(ctx, project, userId, siteLog.id);

    const countRow = await ctx.trx
      .selectFrom('ludy_projects.project_site_log_photo')
      .select(({ fn }) => fn.countAll<string>().as('n'))
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('site_log_id', '=', siteLog.id)
      .executeTakeFirst();
    if (Number(countRow?.n ?? 0) >= PROJECT_SITE_LOG_PHOTOS_MAX_PER_LOG) {
      throw new DomainError(
        'PROJECT_SITE_LOG_PHOTO_LIMIT',
        409,
        `Mỗi nhật ký công trường chỉ đính kèm tối đa ${PROJECT_SITE_LOG_PHOTOS_MAX_PER_LOG} ảnh`,
      );
    }

    const row = (await ctx.trx
      .insertInto('ludy_projects.project_site_log_photo')
      .values({
        org_id: ctx.orgId,
        id: input.photoId,
        project_id: project.id,
        site_log_id: siteLog.id,
        photo_kind: input.photoKind,
        caption: input.caption,
        sort_order: input.sortOrder,
        filename: input.filename,
        content_type: input.contentType,
        size_bytes: String(input.sizeBytes),
        sha256: input.sha256,
        storage_key: expectedKey,
        portal_visible: input.portalVisible,
        uploaded_by: userId,
        created_at: ctx.now,
      })
      .returning(PHOTO_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawSiteLogPhotoRow;

    if (input.storageReservationId !== undefined) {
      await ctx.run('kernel.file.upload.release_reservation', {
        reservationId: input.storageReservationId.toLowerCase(),
        sizeBytes: Number(row.size_bytes),
      });
    }

    await ctx.trx
      .updateTable('ludy_projects.project_site_log')
      .set({ updated_at: nextSiteLogUpdatedAt(ctx.now, siteLog.updated_at) })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', siteLog.id)
      .execute();

    const profiles = await memberProfilesMap(ctx.trx, [userId]);

    ctx.audit({
      projectId: project.id,
      siteLogId: siteLog.id,
      photoId: row.id,
      photoKind: row.photo_kind,
      filename: auditValue(PHOTO_COLS, 'filename', row.filename),
      contentType: row.content_type,
      sizeBytes: Number(row.size_bytes),
      portalVisible: row.portal_visible,
    });
    await ctx.emit('projects.site_log.photo_attached', {
      projectId: project.id,
      siteLogId: siteLog.id,
      photoId: row.id,
      photoKind: row.photo_kind,
    });

    return {
      photo: hydratePhoto(row, profiles),
    };
  },
});

export const projectSiteLogPhotoUpdate = defineCommand({
  name: 'projects.site_log.photo_update',
  input: zProjectSiteLogPhotoUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_site_log_photo', [
      'photo_kind',
      'caption',
      'sort_order',
      'portal_visible',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_site_log', ['updated_at']),
    tableWrite(TABLES, 'ludy_projects', 'project_subcontract_cert', ['updated_at']),
    tableWrite(TABLES, 'ludy_projects', 'project_material_receipt', ['updated_at']),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectSiteLogPhotoMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);

    const siteLog = (await ctx.trx
      .selectFrom('ludy_projects.project_site_log')
      .select(['id', 'status', 'portal_visible', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.siteLogId)
      .forUpdate()
      .executeTakeFirst()) as
      | { id: string; status: ProjectSiteLogStatus; portal_visible: boolean; updated_at: Date | string }
      | undefined;
    if (!siteLog) throw siteLogNotFound();

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_site_log_photo')
      .select(PHOTO_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('site_log_id', '=', siteLog.id)
      .where('id', '=', input.photoId)
      .forUpdate()
      .executeTakeFirst()) as RawSiteLogPhotoRow | undefined;
    if (!existing) throw siteLogPhotoNotFound();

    if (
      input.portalVisible !== undefined ||
      existing.portal_visible ||
      siteLog.status === 'published' ||
      siteLog.portal_visible
    ) {
      assertCanManage(ctx, project, userId);
    }

    await assertSiteLogNotLockedByApprovedSubcontractCert(ctx.trx, ctx.orgId, project.id, siteLog.id);
    await assertSiteLogNotLockedByApprovedMaterialReceipt(ctx.trx, ctx.orgId, project.id, siteLog.id);
    await invalidatePendingSubcontractCertsForSiteLog(ctx, project, userId, siteLog.id);
    await invalidatePendingMaterialReceiptsForSiteLog(ctx, project, userId, siteLog.id);

    const patch: {
      photo_kind?: ProjectSiteLogPhotoKind;
      caption?: string;
      sort_order?: number;
      portal_visible?: boolean;
    } = {};
    if (input.photoKind !== undefined) patch.photo_kind = input.photoKind;
    if (input.caption !== undefined) patch.caption = input.caption;
    if (input.sortOrder !== undefined) patch.sort_order = input.sortOrder;
    if (input.portalVisible !== undefined) patch.portal_visible = input.portalVisible;
    if (Object.keys(patch).length === 0) {
      throw new DomainError('VALIDATION', 422, 'Cần chọn ít nhất một trường để cập nhật ảnh công trường');
    }

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_site_log_photo')
      .set(patch)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('site_log_id', '=', siteLog.id)
      .where('id', '=', existing.id)
      .returning(PHOTO_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawSiteLogPhotoRow;

    await ctx.trx
      .updateTable('ludy_projects.project_site_log')
      .set({ updated_at: nextSiteLogUpdatedAt(ctx.now, siteLog.updated_at) })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', siteLog.id)
      .execute();

    const profiles = await memberProfilesMap(ctx.trx, [updated.uploaded_by]);

    ctx.audit({
      projectId: project.id,
      siteLogId: siteLog.id,
      photoId: updated.id,
      photoKind: updated.photo_kind,
      sortOrder: Number(updated.sort_order),
      portalVisible: updated.portal_visible,
    });
    await ctx.emit('projects.site_log.photo_updated', {
      projectId: project.id,
      siteLogId: siteLog.id,
      photoId: updated.id,
    });

    return {
      photo: hydratePhoto(updated, profiles),
    };
  },
});

export const projectSiteLogPhotoDelete = defineCommand({
  name: 'projects.site_log.photo_delete',
  input: zProjectSiteLogPhotoDeleteInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_site_log_photo', ['org_id', 'project_id', 'site_log_id', 'id']),
    tableWrite(TABLES, 'ludy_projects', 'project_site_log', ['updated_at']),
    tableWrite(TABLES, 'ludy_projects', 'project_subcontract_cert', ['updated_at']),
    tableWrite(TABLES, 'ludy_projects', 'project_material_receipt', ['updated_at']),
    // AFTER DELETE trigger project_site_log_photo_enqueue_blob_cleanup enqueues the doomed storage_key.
    tableWrite(TABLES, 'ludy_projects', 'task_attachment_blob_cleanup', [
      'org_id',
      'storage_key',
      'queued_at',
      'not_before',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectSiteLogPhotoDeleteResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);

    const siteLog = (await ctx.trx
      .selectFrom('ludy_projects.project_site_log')
      .select(['id', 'status', 'portal_visible', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.siteLogId)
      .forUpdate()
      .executeTakeFirst()) as
      | { id: string; status: ProjectSiteLogStatus; portal_visible: boolean; updated_at: Date | string }
      | undefined;
    if (!siteLog) throw siteLogNotFound();

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_site_log_photo')
      .select(['id', 'filename', 'storage_key', 'portal_visible', 'uploaded_by'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('site_log_id', '=', siteLog.id)
      .where('id', '=', input.photoId)
      .forUpdate()
      .executeTakeFirst()) as
      | {
          id: string;
          filename: string;
          storage_key: string;
          portal_visible: boolean;
          uploaded_by: string;
        }
      | undefined;
    if (!existing) throw siteLogPhotoNotFound();

    if (
      existing.portal_visible ||
      siteLog.status === 'published' ||
      siteLog.portal_visible ||
      existing.uploaded_by !== userId
    ) {
      assertCanManage(ctx, project, userId);
    }

    await assertSiteLogNotLockedByApprovedSubcontractCert(ctx.trx, ctx.orgId, project.id, siteLog.id);
    await assertSiteLogNotLockedByApprovedMaterialReceipt(ctx.trx, ctx.orgId, project.id, siteLog.id);
    await invalidatePendingSubcontractCertsForSiteLog(ctx, project, userId, siteLog.id);
    await invalidatePendingMaterialReceiptsForSiteLog(ctx, project, userId, siteLog.id);

    await ctx.trx
      .deleteFrom('ludy_projects.project_site_log_photo')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('site_log_id', '=', siteLog.id)
      .where('id', '=', existing.id)
      .execute();

    await ctx.trx
      .updateTable('ludy_projects.project_site_log')
      .set({ updated_at: nextSiteLogUpdatedAt(ctx.now, siteLog.updated_at) })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', siteLog.id)
      .execute();

    ctx.audit({
      projectId: project.id,
      siteLogId: siteLog.id,
      photoId: existing.id,
      filename: auditValue(PHOTO_COLS, 'filename', existing.filename),
      deleted: true,
    });
    await ctx.emit('projects.site_log.photo_deleted', {
      projectId: project.id,
      siteLogId: siteLog.id,
      photoId: existing.id,
    });

    return {
      projectId: project.id,
      siteLogId: siteLog.id,
      photoId: existing.id,
      deleted: true,
      storageKey: existing.storage_key,
    };
  },
});

export const projectSiteLogCommands = [
  projectSiteLogCreate,
  projectSiteLogUpdate,
  projectSiteLogPublish,
  projectSiteLogDelete,
  projectSiteLogPhotoAttach,
  projectSiteLogPhotoUpdate,
  projectSiteLogPhotoDelete,
] as const;

export const projectSiteLogQueries = [
  projectSiteLogList,
  projectSiteLogGet,
  projectSiteLogPhotoDownloadMeta,
] as const;
