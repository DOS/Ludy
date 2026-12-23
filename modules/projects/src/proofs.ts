// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 38A Slice 1 (#12078): Visual Deliverable Proofing, Revision Versioning,
// Pinned Markup Comments, and Internal Sign-Off Commands & Queries.
// Every state write executes through Runtime.execute() with canonical lock order
// (project -> project_deliverable_proof -> project_deliverable_proof_pin) and exact decimal.js
// coordinate validation.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  PROJECT_PROOF_MAX_PER_PROJECT,
  PROJECT_PROOF_PINS_MAX_PER_PROOF,
  PROJECT_PROOF_PINS_MAX_PER_REVISION,
  PROJECT_PROOF_REVISIONS_MAX,
  PROJECT_PROOF_REVISION_FILENAME_MAX,
  PROJECT_PROOF_REVISION_MAX_BYTES,
  PROJECT_PROOF_REVISION_NOTES_MAX,
  PROJECT_PROOF_REVISION_PAGE_COUNT_MAX,
  auditValue,
  tableWrite,
  zId,
  zProjectProofAllowedMime,
  zProjectProofArchiveInput,
  zProjectProofCreateInput,
  zProjectProofDecideInput,
  zProjectProofGetInput,
  zProjectProofListInput,
  zProjectProofPinCreateInput,
  zProjectProofPinLinkTaskInput,
  zProjectProofPinResolveInput,
  zProjectProofUpdateInput,
  type ProjectProofAllowedMime,
  type ProjectProofArchiveResult,
  type ProjectProofDecidedVia,
  type ProjectProofDecision,
  type ProjectProofDetail,
  type ProjectProofItem,
  type ProjectProofKind,
  type ProjectProofListResult,
  type ProjectProofMutateResult,
  type ProjectProofPinAuthorKind,
  type ProjectProofPinItem,
  type ProjectProofPinLinkTaskResult,
  type ProjectProofPinMutateResult,
  type ProjectProofPinStatus,
  type ProjectProofRevisionItem,
  type ProjectProofRevisionUploadResult,
  type ProjectProofStatus,
  type ProjectProofSummary,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { loadProjectColumns, resolveTaskColumnId } from './columns.ts';
import { toIso } from './expenses.ts';
import { allocateProjectTaskNumber } from './github.ts';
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
  type Trx,
} from './shared.ts';

const TABLES = projectsManifest.tables;
const PROOF_COLS = TABLES.ludy_projects.project_deliverable_proof;
const REV_COLS = TABLES.ludy_projects.project_deliverable_proof_revision;
const PIN_COLS = TABLES.ludy_projects.project_deliverable_proof_pin;

const projectTarget = (input: { projectId: string }) => ({ type: 'projects.project', id: input.projectId });

const proofNotFound = () =>
  new DomainError('PROJECT_PROOF_NOT_FOUND', 404, 'Không tìm thấy bản duyệt bàn giao này trong dự án');
const revisionNotFound = () =>
  new DomainError('PROJECT_PROOF_REVISION_NOT_FOUND', 404, 'Không tìm thấy phiên bản tệp của bản duyệt này');
const pinNotFound = () =>
  new DomainError('PROJECT_PROOF_PIN_NOT_FOUND', 404, 'Không tìm thấy ghim góp ý này trong bản duyệt');

export interface ProjectProofRevisionDownloadMeta {
  revisionId: string;
  projectId: string;
  proofId: string;
  filename: string;
  contentType: ProjectProofAllowedMime;
  sizeBytes: number;
  sha256: string;
  storageKey: string;
}

interface RawProofRow {
  id: string;
  project_id: string;
  seq_no: number;
  code: string;
  title: string;
  description: string | null;
  deliverable_kind: ProjectProofKind;
  status: ProjectProofStatus;
  portal_visible: boolean;
  current_revision_no: number;
  decision: ProjectProofDecision | null;
  decision_revision_id: string | null;
  decision_note: string | null;
  decided_via: ProjectProofDecidedVia | null;
  decided_by_user_id: string | null;
  decided_by_name: string | null;
  decided_at: Date | string | null;
  tainted: boolean;
  archived_at: Date | string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface RawRevisionRow {
  id: string;
  project_id: string;
  proof_id: string;
  revision_no: number;
  filename: string;
  content_type: ProjectProofAllowedMime;
  size_bytes: string | number;
  sha256: string;
  page_count: number;
  notes: string | null;
  uploaded_by: string | null;
  created_at: Date | string;
}

interface RawPinRow {
  id: string;
  project_id: string;
  proof_id: string;
  revision_id: string;
  pin_no: number;
  page_no: number;
  x_pct: string;
  y_pct: string;
  body: string;
  author_kind: ProjectProofPinAuthorKind;
  author_name: string;
  status: ProjectProofPinStatus;
  resolved_by: string | null;
  resolved_at: Date | string | null;
  linked_task_id: string | null;
  tainted: boolean;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface ProofStatsRow {
  proof_id: string;
  revision_count: number;
  open_pin_count: number;
  total_pin_count: number;
  latest_revision_id: string | null;
  latest_filename: string | null;
  latest_content_type: ProjectProofAllowedMime | null;
}

const PROOF_SELECT_COLS = [
  'id',
  'project_id',
  'seq_no',
  'code',
  'title',
  'description',
  'deliverable_kind',
  'status',
  'portal_visible',
  'current_revision_no',
  'decision',
  'decision_revision_id',
  'decision_note',
  'decided_via',
  'decided_by_user_id',
  'decided_by_name',
  'decided_at',
  'tainted',
  'archived_at',
  'created_by',
  'created_at',
  'updated_at',
] as const;

const REVISION_SELECT_COLS = [
  'id',
  'project_id',
  'proof_id',
  'revision_no',
  'filename',
  'content_type',
  'size_bytes',
  'sha256',
  'page_count',
  'notes',
  'uploaded_by',
  'created_at',
] as const;

const PIN_SELECT_COLS = [
  'id',
  'project_id',
  'proof_id',
  'revision_id',
  'pin_no',
  'page_no',
  'x_pct',
  'y_pct',
  'body',
  'author_kind',
  'author_name',
  'status',
  'resolved_by',
  'resolved_at',
  'linked_task_id',
  'tainted',
  'created_by',
  'created_at',
  'updated_at',
] as const;

function normalizeOptionalText(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function sliceUtf16Safe(value: string, maxLen: number): string {
  if (value.length <= maxLen) return value;
  let end = maxLen;
  if (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return value.slice(0, end);
}

function normalizePercentCoord(raw: string): string {
  let dec: InstanceType<typeof Decimal>;
  try {
    dec = new Decimal(raw.trim());
  } catch {
    throw new DomainError('VALIDATION', 422, 'Tọa độ ghim góp ý phải nằm trong khoảng từ 0 đến 100%');
  }
  if (!dec.isFinite() || dec.lt(0) || dec.gt(100)) {
    throw new DomainError('VALIDATION', 422, 'Tọa độ ghim góp ý phải nằm trong khoảng từ 0 đến 100%');
  }
  return dec.toFixed(4);
}

async function fetchVisibleTaskIds(trx: Trx, orgId: string, taskIds: string[]): Promise<Set<string>> {
  const unique = [...new Set(taskIds.filter((id) => id.length > 0))];
  if (unique.length === 0) return new Set();
  const rows = await trx
    .selectFrom('ludy_kernel.task')
    .select('id')
    .where('org_id', '=', orgId)
    .where('id', 'in', unique)
    .execute();
  return new Set(rows.map((r) => r.id));
}

function safePublicMemberName(
  profiles: ReadonlyMap<string, MemberProfile>,
  userId: string,
  fallback: string,
): string {
  const display = profiles.get(userId)?.displayName?.trim() ?? '';
  if (display.length > 0 && !display.includes('@')) {
    return sliceUtf16Safe(display, 120);
  }
  return fallback;
}

function hydrateRevision(row: RawRevisionRow, profiles: Map<string, MemberProfile>): ProjectProofRevisionItem {
  return {
    id: row.id,
    projectId: row.project_id,
    proofId: row.proof_id,
    revisionNo: Number(row.revision_no),
    filename: row.filename,
    contentType: row.content_type,
    sizeBytes: Number(row.size_bytes),
    sha256: row.sha256,
    pageCount: Number(row.page_count),
    notes: row.notes,
    uploadedBy: row.uploaded_by,
    uploadedByName: ownerDisplayName(profiles, row.uploaded_by),
    createdAt: toIso(row.created_at),
  };
}

function hydratePin(
  row: RawPinRow,
  profiles: Map<string, MemberProfile>,
  visibleTasks: Set<string>,
): ProjectProofPinItem {
  return {
    id: row.id,
    projectId: row.project_id,
    proofId: row.proof_id,
    revisionId: row.revision_id,
    pinNo: Number(row.pin_no),
    pageNo: Number(row.page_no),
    xPct: String(row.x_pct),
    yPct: String(row.y_pct),
    body: row.body,
    authorKind: row.author_kind,
    authorName: row.author_name,
    status: row.status,
    resolvedBy: row.resolved_by,
    resolvedByName: ownerDisplayName(profiles, row.resolved_by),
    resolvedAt: row.resolved_at !== null ? toIso(row.resolved_at) : null,
    linkedTaskId:
      row.linked_task_id !== null && visibleTasks.has(row.linked_task_id) ? row.linked_task_id : null,
    tainted: Boolean(row.tainted),
    createdBy: row.created_by,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function hydrateProof(
  row: RawProofRow,
  stats: ProofStatsRow | undefined,
  profiles: Map<string, MemberProfile>,
): ProjectProofItem {
  return {
    id: row.id,
    projectId: row.project_id,
    seqNo: Number(row.seq_no),
    code: row.code,
    title: row.title,
    description: row.description,
    deliverableKind: row.deliverable_kind,
    status: row.status,
    portalVisible: Boolean(row.portal_visible),
    currentRevisionNo: Number(row.current_revision_no),
    revisionCount: Number(stats?.revision_count ?? 0),
    openPinCount: Number(stats?.open_pin_count ?? 0),
    totalPinCount: Number(stats?.total_pin_count ?? 0),
    latestRevisionId: stats?.latest_revision_id ?? null,
    latestFilename: stats?.latest_filename ?? null,
    latestContentType: stats?.latest_content_type ?? null,
    decision: row.decision,
    decisionRevisionId: row.decision_revision_id,
    decisionNote: row.decision_note,
    decidedVia: row.decided_via,
    decidedByUserId: row.decided_by_user_id,
    decidedByName: row.decided_by_name,
    decidedAt: row.decided_at !== null ? toIso(row.decided_at) : null,
    tainted: Boolean(row.tainted),
    archivedAt: row.archived_at !== null ? toIso(row.archived_at) : null,
    createdBy: row.created_by,
    createdByName: ownerDisplayName(profiles, row.created_by),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

async function loadProofStatsMap(
  trx: Trx,
  orgId: string,
  projectId: string,
  proofIds: string[],
): Promise<Map<string, ProofStatsRow>> {
  if (proofIds.length === 0) return new Map();
  const idList = sql.join(proofIds.map((id) => sql`${id}::uuid`));
  const { rows } = await sql<ProofStatsRow>`
    SELECT
      pf.id AS proof_id,
      COALESCE(rev_agg.revision_count, 0)::int AS revision_count,
      COALESCE(pin_agg.open_pin_count, 0)::int AS open_pin_count,
      COALESCE(pin_agg.total_pin_count, 0)::int AS total_pin_count,
      latest_rev.id AS latest_revision_id,
      latest_rev.filename AS latest_filename,
      latest_rev.content_type AS latest_content_type
    FROM ludy_projects.project_deliverable_proof pf
    LEFT JOIN LATERAL (
      SELECT pg_catalog.count(*)::int AS revision_count
      FROM ludy_projects.project_deliverable_proof_revision r
      WHERE r.org_id = pf.org_id
        AND r.project_id = pf.project_id
        AND r.proof_id = pf.id
    ) rev_agg ON true
    LEFT JOIN LATERAL (
      SELECT r.id, r.filename, r.content_type
      FROM ludy_projects.project_deliverable_proof_revision r
      WHERE r.org_id = pf.org_id
        AND r.project_id = pf.project_id
        AND r.proof_id = pf.id
      ORDER BY r.revision_no DESC, r.id DESC
      LIMIT 1
    ) latest_rev ON true
    LEFT JOIN LATERAL (
      SELECT
        pg_catalog.count(*)::int AS total_pin_count,
        pg_catalog.count(*) FILTER (WHERE pn.status = 'open')::int AS open_pin_count
      FROM ludy_projects.project_deliverable_proof_pin pn
      WHERE pn.org_id = pf.org_id
        AND pn.project_id = pf.project_id
        AND pn.proof_id = pf.id
    ) pin_agg ON true
    WHERE pf.org_id = ${orgId}::uuid
      AND pf.project_id = ${projectId}::uuid
      AND pf.id IN (${idList})`.execute(trx);
  return new Map(rows.map((r) => [r.proof_id, r]));
}

export async function loadProjectProofSummary(
  trx: Trx,
  orgId: string,
  projectId: string,
): Promise<ProjectProofSummary> {
  const [{ rows: proofRows }, { rows: pinRows }] = await Promise.all([
    sql<{
      total: number;
      draft_cnt: number;
      in_review_cnt: number;
      changes_requested_cnt: number;
      approved_cnt: number;
      archived_cnt: number;
      portal_visible_cnt: number;
    }>`
      SELECT
        pg_catalog.count(*)::int AS total,
        pg_catalog.count(*) FILTER (WHERE pf.status = 'draft')::int AS draft_cnt,
        pg_catalog.count(*) FILTER (WHERE pf.status = 'in_review')::int AS in_review_cnt,
        pg_catalog.count(*) FILTER (WHERE pf.status = 'changes_requested')::int AS changes_requested_cnt,
        pg_catalog.count(*) FILTER (WHERE pf.status = 'approved')::int AS approved_cnt,
        pg_catalog.count(*) FILTER (WHERE pf.status = 'archived')::int AS archived_cnt,
        pg_catalog.count(*) FILTER (WHERE pf.portal_visible = true AND pf.archived_at IS NULL AND pf.status NOT IN ('archived', 'draft'))::int AS portal_visible_cnt
      FROM ludy_projects.project_deliverable_proof pf
      WHERE pf.org_id = ${orgId}::uuid
        AND pf.project_id = ${projectId}::uuid`.execute(trx),
    sql<{ open_pin_cnt: number }>`
      SELECT pg_catalog.count(*)::int AS open_pin_cnt
      FROM ludy_projects.project_deliverable_proof_pin pn
      JOIN ludy_projects.project_deliverable_proof pf
        ON pf.org_id = pn.org_id
       AND pf.project_id = pn.project_id
       AND pf.id = pn.proof_id
      WHERE pn.org_id = ${orgId}::uuid
        AND pn.project_id = ${projectId}::uuid
        AND pn.status = 'open'
        AND pf.archived_at IS NULL
        AND pf.status <> 'archived'`.execute(trx),
  ]);
  const r = proofRows[0];
  const p = pinRows[0];
  return {
    total: Number(r?.total ?? 0),
    draft: Number(r?.draft_cnt ?? 0),
    inReview: Number(r?.in_review_cnt ?? 0),
    changesRequested: Number(r?.changes_requested_cnt ?? 0),
    approved: Number(r?.approved_cnt ?? 0),
    archived: Number(r?.archived_cnt ?? 0),
    portalVisibleCount: Number(r?.portal_visible_cnt ?? 0),
    openPinCount: Number(p?.open_pin_cnt ?? 0),
  };
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export const projectProofList = defineQuery({
  name: 'projects.proof.list',
  input: zProjectProofListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectProofListResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    const canManage = canManageProject(ctx.role, userId, project.owner_user_id);

    let countQ = ctx.trx
      .selectFrom('ludy_projects.project_deliverable_proof')
      .select(({ fn }) => fn.countAll<string>().as('n'))
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id);
    let rowsQ = ctx.trx
      .selectFrom('ludy_projects.project_deliverable_proof')
      .select(PROOF_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id);

    if (input.status !== undefined) {
      countQ = countQ.where('status', '=', input.status);
      rowsQ = rowsQ.where('status', '=', input.status);
    } else if (!input.includeArchived) {
      countQ = countQ.where('status', '!=', 'archived').where('archived_at', 'is', null);
      rowsQ = rowsQ.where('status', '!=', 'archived').where('archived_at', 'is', null);
    }

    const [countRow, rawRows, summary] = await Promise.all([
      countQ.executeTakeFirst(),
      rowsQ
        .orderBy('seq_no', 'desc')
        .orderBy('id', 'desc')
        .limit(input.limit)
        .offset(input.offset)
        .execute() as Promise<RawProofRow[]>,
      loadProjectProofSummary(ctx.trx, ctx.orgId, project.id),
    ]);

    const proofIds = rawRows.map((r) => r.id);
    const userIds = rawRows
      .flatMap((r) => [r.created_by, r.decided_by_user_id])
      .filter((id): id is string => id !== null);
    const [statsMap, profiles] = await Promise.all([
      loadProofStatsMap(ctx.trx, ctx.orgId, project.id, proofIds),
      memberProfilesMap(ctx.trx, userIds),
    ]);

    return {
      projectId: project.id,
      items: rawRows.map((r) => hydrateProof(r, statsMap.get(r.id), profiles)),
      total: Number(countRow?.n ?? 0),
      summary,
      canManage,
    };
  },
});

export const projectProofGet = defineQuery({
  name: 'projects.proof.get',
  input: zProjectProofGetInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectProofDetail> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    const canManage = canManageProject(ctx.role, userId, project.owner_user_id);

    const row = (await ctx.trx
      .selectFrom('ludy_projects.project_deliverable_proof')
      .select(PROOF_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.proofId)
      .executeTakeFirst()) as RawProofRow | undefined;
    if (!row) throw proofNotFound();

    const [revRows, pinRows, statsMap] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_projects.project_deliverable_proof_revision')
        .select(REVISION_SELECT_COLS)
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('proof_id', '=', row.id)
        .orderBy('revision_no', 'desc')
        .orderBy('id', 'desc')
        .limit(PROJECT_PROOF_REVISIONS_MAX)
        .execute() as Promise<RawRevisionRow[]>,
      ctx.trx
        .selectFrom('ludy_projects.project_deliverable_proof_pin')
        .select(PIN_SELECT_COLS)
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('proof_id', '=', row.id)
        .orderBy('pin_no', 'asc')
        .orderBy('id', 'asc')
        .limit(PROJECT_PROOF_PINS_MAX_PER_PROOF)
        .execute() as Promise<RawPinRow[]>,
      loadProofStatsMap(ctx.trx, ctx.orgId, project.id, [row.id]),
    ]);

    const userIds = [
      row.created_by,
      row.decided_by_user_id,
      ...revRows.map((r) => r.uploaded_by),
      ...pinRows.flatMap((p) => [p.resolved_by, p.created_by]),
    ].filter((id): id is string => id !== null);
    const linkedTaskIds = pinRows
      .map((p) => p.linked_task_id)
      .filter((id): id is string => id !== null);

    const [profiles, visibleTasks] = await Promise.all([
      memberProfilesMap(ctx.trx, userIds),
      fetchVisibleTaskIds(ctx.trx, ctx.orgId, linkedTaskIds),
    ]);

    return {
      proof: hydrateProof(row, statsMap.get(row.id), profiles),
      revisions: revRows.map((r) => hydrateRevision(r, profiles)),
      pins: pinRows.map((p) => hydratePin(p, profiles, visibleTasks)),
      canManage,
    };
  },
});

const zProjectProofRevisionDownloadMetaInput = z.strictObject({
  revisionId: zId,
});

export const projectProofRevisionDownloadMeta = defineQuery({
  name: 'projects.proof.revision_download_meta',
  input: zProjectProofRevisionDownloadMetaInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectProofRevisionDownloadMeta> => {
    userOf(ctx.actor);
    const row = (await ctx.trx
      .selectFrom('ludy_projects.project_deliverable_proof_revision')
      .select(['id', 'project_id', 'proof_id', 'filename', 'content_type', 'size_bytes', 'sha256', 'storage_key'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.revisionId)
      .executeTakeFirst()) as
      | {
          id: string;
          project_id: string;
          proof_id: string;
          filename: string;
          content_type: ProjectProofAllowedMime;
          size_bytes: string | number;
          sha256: string;
          storage_key: string;
        }
      | undefined;
    if (!row) throw revisionNotFound();

    // Ensure caller can view the parent project (enforces non-template and visibility).
    await loadProject(ctx.trx, ctx.orgId, row.project_id, false);

    return {
      revisionId: row.id,
      projectId: row.project_id,
      proofId: row.proof_id,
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

export const projectProofCreate = defineCommand({
  name: 'projects.proof.create',
  input: zProjectProofCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_deliverable_proof', [
      'org_id',
      'id',
      'project_id',
      'seq_no',
      'code',
      'title',
      'description',
      'deliverable_kind',
      'status',
      'portal_visible',
      'current_revision_no',
      'tainted',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectProofMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);
    assertCanManage(ctx, project, userId);
    if (input.portalVisible) {
      throw new DomainError(
        'PROJECT_PROOF_NO_REVISION',
        422,
        'Cần tải lên ít nhất một phiên bản tệp trước khi chia sẻ bản duyệt lên cổng khách hàng',
      );
    }

    const lockKey = `projects.proof.seq:${ctx.orgId}:${project.id}`;
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${lockKey}, 0))`.execute(ctx.trx);

    const { rows: seqRows } = await sql<{ cnt: number; next_seq: number }>`
      SELECT
        pg_catalog.count(*)::int AS cnt,
        (COALESCE(pg_catalog.max(pf.seq_no), 0) + 1)::int AS next_seq
      FROM ludy_projects.project_deliverable_proof pf
      WHERE pf.org_id = ${ctx.orgId}::uuid
        AND pf.project_id = ${project.id}::uuid`.execute(ctx.trx);
    const cnt = Number(seqRows[0]?.cnt ?? 0);
    if (cnt >= PROJECT_PROOF_MAX_PER_PROJECT) {
      throw new DomainError(
        'PROJECT_PROOFS_MAX',
        422,
        `Mỗi dự án chỉ tạo tối đa ${PROJECT_PROOF_MAX_PER_PROJECT} bản duyệt bàn giao`,
      );
    }

    const seqNo = Number(seqRows[0]?.next_seq ?? 1);
    const code = `PRF-${String(seqNo).padStart(3, '0')}`;
    const inserted = (await ctx.trx
      .insertInto('ludy_projects.project_deliverable_proof')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        seq_no: seqNo,
        code,
        title: input.title,
        description: normalizeOptionalText(input.description) ?? null,
        deliverable_kind: input.deliverableKind,
        status: 'draft',
        portal_visible: input.portalVisible,
        current_revision_no: 0,
        tainted: false,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(PROOF_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawProofRow;

    const [profiles, summary] = await Promise.all([
      memberProfilesMap(ctx.trx, [userId]),
      loadProjectProofSummary(ctx.trx, ctx.orgId, project.id),
    ]);

    ctx.audit({
      projectId: project.id,
      proofId: inserted.id,
      code: inserted.code,
      title: auditValue(PROOF_COLS, 'title', inserted.title),
      deliverableKind: inserted.deliverable_kind,
      portalVisible: inserted.portal_visible,
    });
    await ctx.emit('projects.proof.created', {
      projectId: project.id,
      proofId: inserted.id,
      code: inserted.code,
    });

    return {
      proof: hydrateProof(inserted, undefined, profiles),
      summary,
    };
  },
});

export const projectProofUpdate = defineCommand({
  name: 'projects.proof.update',
  input: zProjectProofUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_deliverable_proof', [
      'title',
      'description',
      'deliverable_kind',
      'portal_visible',
      'status',
      'decision',
      'decision_revision_id',
      'decision_note',
      'decided_via',
      'decided_by_user_id',
      'decided_by_name',
      'decided_by_email_hash',
      'decided_at',
      'tainted',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectProofMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);
    assertCanManage(ctx, project, userId);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_deliverable_proof')
      .select(PROOF_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.proofId)
      .forUpdate()
      .executeTakeFirst()) as RawProofRow | undefined;
    if (!existing) throw proofNotFound();
    if (existing.status === 'archived' || existing.archived_at !== null) {
      throw new DomainError('PROJECT_PROOF_ARCHIVED', 409, 'Bản duyệt bàn giao này đã được lưu trữ');
    }
    if (input.status !== undefined && existing.status === 'approved') {
      throw new DomainError(
        'PROJECT_PROOF_ALREADY_APPROVED',
        409,
        'Bản duyệt này đã được chốt duyệt, không thể đổi trạng thái',
      );
    }
    if ((input.status === 'in_review' || input.portalVisible === true) && Number(existing.current_revision_no) < 1) {
      throw new DomainError(
        'PROJECT_PROOF_NO_REVISION',
        422,
        'Cần tải lên ít nhất một phiên bản tệp trước khi chia sẻ hoặc chuyển sang chờ duyệt',
      );
    }
    const finalStatus = input.status ?? existing.status;
    if (finalStatus === 'draft' && input.portalVisible === true) {
      throw new DomainError(
        'VALIDATION',
        422,
        'Không thể bật hiển thị cổng khách hàng khi bản duyệt ở trạng thái nháp',
      );
    }

    const nextPortalVisible =
      finalStatus === 'draft' ? false : input.portalVisible !== undefined ? input.portalVisible : undefined;

    const clearingChangesDecision =
      input.status !== undefined &&
      (input.status === 'draft' || input.status === 'in_review') &&
      existing.decision === 'changes_requested';

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_deliverable_proof')
      .set({
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.description !== undefined
          ? { description: normalizeOptionalText(input.description) ?? null }
          : {}),
        ...(input.deliverableKind !== undefined ? { deliverable_kind: input.deliverableKind } : {}),
        ...(nextPortalVisible !== undefined ? { portal_visible: nextPortalVisible } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(clearingChangesDecision
          ? {
              decision: null,
              decision_revision_id: null,
              decision_note: null,
              decided_via: null,
              decided_by_user_id: null,
              decided_by_name: null,
              decided_by_email_hash: null,
              decided_at: null,
              tainted: false,
            }
          : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning(PROOF_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawProofRow;

    const userIds = [updated.created_by, updated.decided_by_user_id].filter(
      (id): id is string => id !== null,
    );
    const [statsMap, profiles, summary] = await Promise.all([
      loadProofStatsMap(ctx.trx, ctx.orgId, project.id, [updated.id]),
      memberProfilesMap(ctx.trx, userIds),
      loadProjectProofSummary(ctx.trx, ctx.orgId, project.id),
    ]);

    ctx.audit({
      projectId: project.id,
      proofId: updated.id,
      code: updated.code,
      status: updated.status,
      portalVisible: updated.portal_visible,
      ...(clearingChangesDecision && existing.decision !== null
        ? {
            previousDecision: existing.decision,
            previousDecisionRevisionId: existing.decision_revision_id,
            previousDecidedVia: existing.decided_via,
          }
        : {}),
    });
    await ctx.emit('projects.proof.updated', {
      projectId: project.id,
      proofId: updated.id,
      code: updated.code,
      status: updated.status,
    });

    return {
      proof: hydrateProof(updated, statsMap.get(updated.id), profiles),
      summary,
    };
  },
});

const zProjectProofRevisionAddInput = z.strictObject({
  revisionId: zId,
  projectId: zId,
  proofId: zId,
  filename: z.string().trim().min(1).max(PROJECT_PROOF_REVISION_FILENAME_MAX),
  contentType: zProjectProofAllowedMime,
  sizeBytes: z.number().int().min(1).max(PROJECT_PROOF_REVISION_MAX_BYTES),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  storageKey: z.string().regex(/^projects\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/),
  pageCount: z.number().int().min(1).max(PROJECT_PROOF_REVISION_PAGE_COUNT_MAX).default(1),
  notes: z.string().trim().max(PROJECT_PROOF_REVISION_NOTES_MAX).nullable().optional(),
});

export const projectProofRevisionAdd = defineCommand({
  name: 'projects.proof.revision_add',
  input: zProjectProofRevisionAddInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_deliverable_proof_revision', [
      'org_id',
      'id',
      'project_id',
      'proof_id',
      'revision_no',
      'filename',
      'content_type',
      'size_bytes',
      'sha256',
      'storage_key',
      'page_count',
      'notes',
      'uploaded_by',
      'created_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_deliverable_proof', [
      'current_revision_no',
      'status',
      'decision',
      'decision_revision_id',
      'decision_note',
      'decided_via',
      'decided_by_user_id',
      'decided_by_name',
      'decided_by_email_hash',
      'decided_at',
      'tainted',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectProofRevisionUploadResult> => {
    const userId = userOf(ctx.actor);
    const expectedKey = `projects/${ctx.orgId}/${input.revisionId}`;
    if (input.storageKey !== expectedKey) {
      throw new DomainError('INVALID', 400, 'Khóa lưu trữ phiên bản bản duyệt không hợp lệ');
    }

    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);
    assertCanManage(ctx, project, userId);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_deliverable_proof')
      .select(PROOF_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.proofId)
      .forUpdate()
      .executeTakeFirst()) as RawProofRow | undefined;
    if (!existing) throw proofNotFound();
    if (existing.status === 'archived' || existing.archived_at !== null) {
      throw new DomainError('PROJECT_PROOF_ARCHIVED', 409, 'Bản duyệt bàn giao này đã được lưu trữ');
    }
    if (existing.status === 'approved') {
      throw new DomainError(
        'PROJECT_PROOF_ALREADY_APPROVED',
        409,
        'Bản duyệt này đã được chốt duyệt, không thể tải thêm phiên bản mới',
      );
    }

    const { rows: revMetaRows } = await sql<{ cnt: number; next_rev: number }>`
      SELECT
        pg_catalog.count(*)::int AS cnt,
        (COALESCE(pg_catalog.max(r.revision_no), 0) + 1)::int AS next_rev
      FROM ludy_projects.project_deliverable_proof_revision r
      WHERE r.org_id = ${ctx.orgId}::uuid
        AND r.project_id = ${project.id}::uuid
        AND r.proof_id = ${existing.id}::uuid`.execute(ctx.trx);
    const cnt = Number(revMetaRows[0]?.cnt ?? 0);
    if (cnt >= PROJECT_PROOF_REVISIONS_MAX) {
      throw new DomainError(
        'PROJECT_PROOF_REVISIONS_MAX',
        422,
        `Mỗi bản duyệt chỉ lưu tối đa ${PROJECT_PROOF_REVISIONS_MAX} phiên bản tệp`,
      );
    }
    const nextRevNo = Number(revMetaRows[0]?.next_rev ?? 1);

    const revRow = (await ctx.trx
      .insertInto('ludy_projects.project_deliverable_proof_revision')
      .values({
        org_id: ctx.orgId,
        id: input.revisionId,
        project_id: project.id,
        proof_id: existing.id,
        revision_no: nextRevNo,
        filename: input.filename,
        content_type: input.contentType,
        size_bytes: String(input.sizeBytes),
        sha256: input.sha256,
        storage_key: expectedKey,
        page_count: input.pageCount,
        notes: normalizeOptionalText(input.notes) ?? null,
        uploaded_by: userId,
        created_at: ctx.now,
      })
      .returning(REVISION_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawRevisionRow;

    const updatedProof = (await ctx.trx
      .updateTable('ludy_projects.project_deliverable_proof')
      .set({
        current_revision_no: nextRevNo,
        status: 'in_review',
        decision: null,
        decision_revision_id: null,
        decision_note: null,
        decided_via: null,
        decided_by_user_id: null,
        decided_by_name: null,
        decided_by_email_hash: null,
        decided_at: null,
        tainted: false,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning(PROOF_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawProofRow;

    const userIds = [userId, updatedProof.created_by].filter((id): id is string => id !== null);
    const [statsMap, profiles] = await Promise.all([
      loadProofStatsMap(ctx.trx, ctx.orgId, project.id, [updatedProof.id]),
      memberProfilesMap(ctx.trx, userIds),
    ]);

    ctx.audit({
      projectId: project.id,
      proofId: existing.id,
      code: existing.code,
      revisionId: revRow.id,
      revisionNo: revRow.revision_no,
      filename: auditValue(REV_COLS, 'filename', revRow.filename),
      contentType: revRow.content_type,
      sizeBytes: Number(revRow.size_bytes),
      pageCount: revRow.page_count,
      ...(existing.decision !== null
        ? {
            previousDecision: existing.decision,
            previousDecisionRevisionId: existing.decision_revision_id,
            previousDecidedVia: existing.decided_via,
          }
        : {}),
    });
    await ctx.emit('projects.proof.revision_added', {
      projectId: project.id,
      proofId: existing.id,
      revisionId: revRow.id,
      revisionNo: revRow.revision_no,
    });

    return {
      revision: hydrateRevision(revRow, profiles),
      proof: hydrateProof(updatedProof, statsMap.get(updatedProof.id), profiles),
    };
  },
});

export const projectProofPinCreate = defineCommand({
  name: 'projects.proof.pin_create',
  input: zProjectProofPinCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_deliverable_proof_pin', [
      'org_id',
      'id',
      'project_id',
      'proof_id',
      'revision_id',
      'pin_no',
      'page_no',
      'x_pct',
      'y_pct',
      'body',
      'author_kind',
      'author_name',
      'status',
      'tainted',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectProofPinMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);

    const proof = (await ctx.trx
      .selectFrom('ludy_projects.project_deliverable_proof')
      .select(['id', 'code', 'status', 'archived_at'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.proofId)
      .forShare()
      .executeTakeFirst()) as
      | { id: string; code: string; status: ProjectProofStatus; archived_at: Date | string | null }
      | undefined;
    if (!proof) throw proofNotFound();
    if (proof.status === 'archived' || proof.archived_at !== null) {
      throw new DomainError('PROJECT_PROOF_ARCHIVED', 409, 'Bản duyệt bàn giao này đã được lưu trữ');
    }
    if (proof.status === 'approved') {
      throw new DomainError(
        'PROJECT_PROOF_ALREADY_APPROVED',
        409,
        'Bản duyệt này đã được chốt duyệt, không thể ghim thêm góp ý mới',
      );
    }

    const rev = await ctx.trx
      .selectFrom('ludy_projects.project_deliverable_proof_revision')
      .select(['id', 'page_count'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('proof_id', '=', proof.id)
      .where('id', '=', input.revisionId)
      .forShare()
      .executeTakeFirst();
    if (!rev) throw revisionNotFound();

    if (input.pageNo < 1 || input.pageNo > Number(rev.page_count)) {
      throw new DomainError(
        'VALIDATION',
        422,
        'Số trang ghim góp ý vượt ngoài phạm vi của phiên bản tệp này',
      );
    }

    const xPct = normalizePercentCoord(input.xPct);
    const yPct = normalizePercentCoord(input.yPct);

    const lockKey = `projects.proof.pin:${ctx.orgId}:${proof.id}`;
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${lockKey}, 0))`.execute(ctx.trx);

    const { rows: countRows } = await sql<{
      proof_pin_count: number;
      rev_pin_count: number;
      next_pin_no: number;
    }>`
      SELECT
        pg_catalog.count(*)::int AS proof_pin_count,
        pg_catalog.count(*) FILTER (WHERE pn.revision_id = ${rev.id}::uuid)::int AS rev_pin_count,
        (COALESCE(pg_catalog.max(pn.pin_no) FILTER (WHERE pn.revision_id = ${rev.id}::uuid), 0) + 1)::int AS next_pin_no
      FROM ludy_projects.project_deliverable_proof_pin pn
      WHERE pn.org_id = ${ctx.orgId}::uuid
        AND pn.project_id = ${project.id}::uuid
        AND pn.proof_id = ${proof.id}::uuid`.execute(ctx.trx);
    const stats = countRows[0];
    if (Number(stats?.proof_pin_count ?? 0) >= PROJECT_PROOF_PINS_MAX_PER_PROOF) {
      throw new DomainError(
        'PROJECT_PROOF_PINS_MAX',
        422,
        `Bản duyệt này đã đạt giới hạn tối đa ${PROJECT_PROOF_PINS_MAX_PER_PROOF} ghim góp ý`,
      );
    }
    if (Number(stats?.rev_pin_count ?? 0) >= PROJECT_PROOF_PINS_MAX_PER_REVISION) {
      throw new DomainError(
        'PROJECT_PROOF_PINS_MAX',
        422,
        `Phiên bản này đã đạt giới hạn tối đa ${PROJECT_PROOF_PINS_MAX_PER_REVISION} ghim góp ý`,
      );
    }

    const profiles = await memberProfilesMap(ctx.trx, [userId]);
    const authorName = safePublicMemberName(profiles, userId, 'Thành viên dự án');

    const inserted = (await ctx.trx
      .insertInto('ludy_projects.project_deliverable_proof_pin')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        proof_id: proof.id,
        revision_id: rev.id,
        pin_no: Number(stats?.next_pin_no ?? 1),
        page_no: input.pageNo,
        x_pct: xPct,
        y_pct: yPct,
        body: input.body,
        author_kind: 'member',
        author_name: authorName,
        status: 'open',
        tainted: false,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(PIN_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawPinRow;

    ctx.audit({
      projectId: project.id,
      proofId: proof.id,
      revisionId: rev.id,
      pinId: inserted.id,
      pinNo: inserted.pin_no,
      body: auditValue(PIN_COLS, 'body', inserted.body),
    });
    await ctx.emit('projects.proof.pin_created', {
      projectId: project.id,
      proofId: proof.id,
      revisionId: rev.id,
      pinId: inserted.id,
    });

    return {
      pin: hydratePin(inserted, profiles, new Set()),
    };
  },
});

export const projectProofPinResolve = defineCommand({
  name: 'projects.proof.pin_resolve',
  input: zProjectProofPinResolveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_deliverable_proof_pin', [
      'status',
      'resolved_by',
      'resolved_at',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectProofPinMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);

    const proof = (await ctx.trx
      .selectFrom('ludy_projects.project_deliverable_proof')
      .select(['id', 'status', 'archived_at'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.proofId)
      .forShare()
      .executeTakeFirst()) as
      | { id: string; status: ProjectProofStatus; archived_at: Date | string | null }
      | undefined;
    if (!proof) throw proofNotFound();
    if (proof.status === 'archived' || proof.archived_at !== null) {
      throw new DomainError('PROJECT_PROOF_ARCHIVED', 409, 'Bản duyệt bàn giao này đã được lưu trữ');
    }

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_deliverable_proof_pin')
      .select(PIN_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('proof_id', '=', proof.id)
      .where('id', '=', input.pinId)
      .forUpdate()
      .executeTakeFirst()) as RawPinRow | undefined;
    if (!existing) throw pinNotFound();

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_deliverable_proof_pin')
      .set({
        status: input.status,
        resolved_by: input.status === 'resolved' ? userId : null,
        resolved_at: input.status === 'resolved' ? ctx.now : null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('proof_id', '=', proof.id)
      .where('id', '=', existing.id)
      .returning(PIN_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawPinRow;

    const userIds = [updated.resolved_by, updated.created_by].filter(
      (id): id is string => id !== null,
    );
    const [profiles, visibleTasks] = await Promise.all([
      memberProfilesMap(ctx.trx, userIds),
      updated.linked_task_id
        ? fetchVisibleTaskIds(ctx.trx, ctx.orgId, [updated.linked_task_id])
        : Promise.resolve(new Set<string>()),
    ]);

    ctx.audit({
      projectId: project.id,
      proofId: proof.id,
      pinId: updated.id,
      fromStatus: existing.status,
      toStatus: updated.status,
    });
    await ctx.emit('projects.proof.pin_resolved', {
      projectId: project.id,
      proofId: proof.id,
      pinId: updated.id,
      status: updated.status,
    });

    return {
      pin: hydratePin(updated, profiles, visibleTasks),
    };
  },
});

// Calls projects.task.create via ctx.run when taskId is omitted (which omits writes), so omits writes here.
export const projectProofPinLinkTask = defineCommand({
  name: 'projects.proof.pin_link_task',
  input: zProjectProofPinLinkTaskInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectProofPinLinkTaskResult> => {
    const userId = userOf(ctx.actor);
    // Canonical lock order: read unlocked before nested task creation, then lock
    // project -> proof -> pin and re-verify invariants so any conflict rolls back atomically.
    const initialProject = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertNotArchived(initialProject);

    const initialProof = (await ctx.trx
      .selectFrom('ludy_projects.project_deliverable_proof')
      .select(['id', 'code', 'title', 'status', 'archived_at'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', initialProject.id)
      .where('id', '=', input.proofId)
      .executeTakeFirst()) as
      | { id: string; code: string; title: string; status: ProjectProofStatus; archived_at: Date | string | null }
      | undefined;
    if (!initialProof) throw proofNotFound();
    if (initialProof.status === 'archived' || initialProof.archived_at !== null) {
      throw new DomainError('PROJECT_PROOF_ARCHIVED', 409, 'Bản duyệt bàn giao này đã được lưu trữ');
    }

    const initialPin = (await ctx.trx
      .selectFrom('ludy_projects.project_deliverable_proof_pin')
      .select(PIN_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', initialProject.id)
      .where('proof_id', '=', initialProof.id)
      .where('id', '=', input.pinId)
      .executeTakeFirst()) as RawPinRow | undefined;
    if (!initialPin) throw pinNotFound();

    let resolvedTaskId: string;
    let createdTask = false;
    let createdTaintedTask = false;
    if (input.taskId !== undefined) {
      const found = await ctx.trx
        .selectFrom('ludy_projects.project_task as pt')
        .innerJoin('ludy_kernel.task as t', (join) =>
          join.onRef('t.org_id', '=', 'pt.org_id').onRef('t.id', '=', 'pt.task_id'),
        )
        .select('pt.task_id')
        .where('pt.org_id', '=', ctx.orgId)
        .where('pt.project_id', '=', initialProject.id)
        .where('pt.task_id', '=', input.taskId)
        .executeTakeFirst();
      if (!found) {
        throw new DomainError('PROJECT_TASK_NOT_FOUND', 404, 'Không tìm thấy công việc được chọn trong dự án');
      }
      resolvedTaskId = found.task_id;
    } else {
      if (initialPin.linked_task_id !== null) {
        throw new DomainError(
          'PROJECT_PROOF_PIN_TASK_ALREADY_LINKED',
          409,
          'Ghim góp ý này đã được liên kết với một công việc trong dự án',
        );
      }
      const snippet = initialPin.body.replace(/\s+/g, ' ').trim();
      const taskTitle = sliceUtf16Safe(`[${initialProof.code} #${initialPin.pin_no}] ${snippet}`, 300);
      const description = sliceUtf16Safe(
        `Bản duyệt: ${initialProof.code} - ${initialProof.title}\nGhim #${initialPin.pin_no} (Trang ${initialPin.page_no}, tọa độ ${initialPin.x_pct}%, ${initialPin.y_pct}%)\nNgười góp ý: ${initialPin.author_name}\n\n${initialPin.body}`,
        10_000,
      );
      if (initialPin.tainted) {
        const created = await ctx.run<{ taskId: string }>('kernel.task.create_from_template', {
          templateId: null,
          title: taskTitle,
          description,
          due: null,
          tainted: true,
        });
        if (input.assigneePositionId !== undefined && input.assigneePositionId !== null) {
          await ctx.run('kernel.task.update', {
            id: created.taskId,
            assigneePositionId: input.assigneePositionId,
          });
        }
        resolvedTaskId = created.taskId;
        createdTask = true;
        createdTaintedTask = true;
      } else {
        const created = await ctx.run<{ projectId: string; taskId: string }>('projects.task.create', {
          projectId: initialProject.id,
          title: taskTitle,
          description,
          assigneePositionId: input.assigneePositionId ?? null,
          priority: 'medium',
          issueType: 'task',
        });
        resolvedTaskId = created.taskId;
        createdTask = true;
      }
    }

    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, createdTaintedTask ? true : 'share');
    assertNotArchived(project);
    if (createdTaintedTask) {
      const columns = await loadProjectColumns(ctx.trx, ctx.orgId, project.id, false);
      const columnId = columns.length > 0 ? resolveTaskColumnId(columns, null, 'todo') : null;
      const taskNumber = await allocateProjectTaskNumber(ctx.trx, ctx.orgId, project.id, ctx.now);
      await ctx.trx
        .insertInto('ludy_projects.project_task')
        .values({
          org_id: ctx.orgId,
          project_id: project.id,
          task_id: resolvedTaskId,
          task_number: taskNumber,
          column_id: columnId,
          priority: 'medium',
          issue_type: 'task',
          added_by: userId,
          created_at: ctx.now,
        })
        .execute();
      await ctx.emit('projects.task.created', {
        projectId: project.id,
        taskId: resolvedTaskId,
        via: 'projects.proof_pin',
      });
    }
    const proof = (await ctx.trx
      .selectFrom('ludy_projects.project_deliverable_proof')
      .select(['id', 'code', 'status', 'archived_at'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.proofId)
      .forShare()
      .executeTakeFirst()) as
      | { id: string; code: string; status: ProjectProofStatus; archived_at: Date | string | null }
      | undefined;
    if (!proof) throw proofNotFound();
    if (proof.status === 'archived' || proof.archived_at !== null) {
      throw new DomainError('PROJECT_PROOF_ARCHIVED', 409, 'Bản duyệt bàn giao này đã được lưu trữ');
    }

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_deliverable_proof_pin')
      .select(PIN_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('proof_id', '=', proof.id)
      .where('id', '=', input.pinId)
      .forUpdate()
      .executeTakeFirst()) as RawPinRow | undefined;
    if (!existing) throw pinNotFound();
    if (createdTask && existing.linked_task_id !== null) {
      throw new DomainError(
        'PROJECT_PROOF_PIN_TASK_ALREADY_LINKED',
        409,
        'Ghim góp ý này đã được liên kết với một công việc trong dự án',
      );
    }

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_deliverable_proof_pin')
      .set({
        linked_task_id: resolvedTaskId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('proof_id', '=', proof.id)
      .where('id', '=', existing.id)
      .returning(PIN_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawPinRow;

    const userIds = [updated.resolved_by, updated.created_by].filter(
      (id): id is string => id !== null,
    );
    const profiles = await memberProfilesMap(ctx.trx, userIds);

    ctx.audit({
      projectId: project.id,
      proofId: proof.id,
      pinId: updated.id,
      taskId: resolvedTaskId,
      createdTask,
    });
    await ctx.emit('projects.proof.pin_linked_task', {
      projectId: project.id,
      proofId: proof.id,
      pinId: updated.id,
      taskId: resolvedTaskId,
    });

    return {
      pin: hydratePin(updated, profiles, new Set([resolvedTaskId])),
      taskId: resolvedTaskId,
      createdTask,
    };
  },
});

export const projectProofDecide = defineCommand({
  name: 'projects.proof.decide',
  input: zProjectProofDecideInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_deliverable_proof', [
      'status',
      'decision',
      'decision_revision_id',
      'decision_note',
      'decided_via',
      'decided_by_user_id',
      'decided_by_name',
      'decided_by_email_hash',
      'decided_at',
      'tainted',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectProofMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);
    assertCanManage(ctx, project, userId);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_deliverable_proof')
      .select(PROOF_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.proofId)
      .forUpdate()
      .executeTakeFirst()) as RawProofRow | undefined;
    if (!existing) throw proofNotFound();
    if (existing.status === 'archived' || existing.archived_at !== null) {
      throw new DomainError('PROJECT_PROOF_ARCHIVED', 409, 'Bản duyệt bàn giao này đã được lưu trữ');
    }
    if (existing.status === 'approved') {
      throw new DomainError('PROJECT_PROOF_ALREADY_APPROVED', 409, 'Bản duyệt này đã được chốt duyệt trước đó');
    }

    const rev = await ctx.trx
      .selectFrom('ludy_projects.project_deliverable_proof_revision')
      .select(['id', 'revision_no'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('proof_id', '=', existing.id)
      .where('id', '=', input.revisionId)
      .forShare()
      .executeTakeFirst();
    if (!rev) throw revisionNotFound();

    if (Number(rev.revision_no) !== Number(existing.current_revision_no)) {
      throw new DomainError(
        'PROJECT_PROOF_REVISION_STALE',
        409,
        'Phiên bản này đã cũ, vui lòng tải lại và xác nhận trên phiên bản mới nhất',
      );
    }

    const actorProfiles = await memberProfilesMap(ctx.trx, [userId]);
    const decidedByName = safePublicMemberName(actorProfiles, userId, 'Quản lý dự án');

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_deliverable_proof')
      .set({
        status: input.decision,
        decision: input.decision,
        decision_revision_id: rev.id,
        decision_note: normalizeOptionalText(input.decisionNote) ?? null,
        decided_via: 'internal',
        decided_by_user_id: userId,
        decided_by_name: decidedByName,
        decided_by_email_hash: null,
        decided_at: ctx.now,
        tainted: false,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning(PROOF_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawProofRow;

    const userIds = [updated.created_by, updated.decided_by_user_id].filter(
      (id): id is string => id !== null,
    );
    const [statsMap, profiles, summary] = await Promise.all([
      loadProofStatsMap(ctx.trx, ctx.orgId, project.id, [updated.id]),
      memberProfilesMap(ctx.trx, userIds),
      loadProjectProofSummary(ctx.trx, ctx.orgId, project.id),
    ]);

    ctx.audit({
      projectId: project.id,
      proofId: updated.id,
      code: updated.code,
      revisionId: rev.id,
      decision: input.decision,
      decidedVia: 'internal',
    });
    await ctx.emit('projects.proof.decided', {
      projectId: project.id,
      proofId: updated.id,
      code: updated.code,
      revisionId: rev.id,
      decision: input.decision,
    });

    return {
      proof: hydrateProof(updated, statsMap.get(updated.id), profiles),
      summary,
    };
  },
});

export const projectProofArchive = defineCommand({
  name: 'projects.proof.archive',
  input: zProjectProofArchiveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_deliverable_proof', [
      'status',
      'portal_visible',
      'archived_at',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectProofArchiveResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);
    assertCanManage(ctx, project, userId);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_deliverable_proof')
      .select(PROOF_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.proofId)
      .forUpdate()
      .executeTakeFirst()) as RawProofRow | undefined;
    if (!existing) throw proofNotFound();

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_deliverable_proof')
      .set({
        status: 'archived',
        portal_visible: false,
        archived_at: existing.archived_at ?? ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning(PROOF_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawProofRow;

    const userIds = [updated.created_by, updated.decided_by_user_id].filter(
      (id): id is string => id !== null,
    );
    const [statsMap, profiles, summary] = await Promise.all([
      loadProofStatsMap(ctx.trx, ctx.orgId, project.id, [updated.id]),
      memberProfilesMap(ctx.trx, userIds),
      loadProjectProofSummary(ctx.trx, ctx.orgId, project.id),
    ]);

    ctx.audit({
      projectId: project.id,
      proofId: updated.id,
      code: updated.code,
    });
    await ctx.emit('projects.proof.archived', {
      projectId: project.id,
      proofId: updated.id,
      code: updated.code,
    });

    return {
      archived: true,
      proof: hydrateProof(updated, statsMap.get(updated.id), profiles),
      summary,
    };
  },
});

export const projectProofCommands = [
  projectProofCreate,
  projectProofUpdate,
  projectProofRevisionAdd,
  projectProofPinCreate,
  projectProofPinResolve,
  projectProofPinLinkTask,
  projectProofDecide,
  projectProofArchive,
] as const;

export const projectProofQueries = [
  projectProofList,
  projectProofGet,
  projectProofRevisionDownloadMeta,
] as const;
