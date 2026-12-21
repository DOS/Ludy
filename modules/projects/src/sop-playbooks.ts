// SPDX-License-Identifier: AGPL-3.0-only
// Wave 31B Slice 1 (#10092): SOP Playbook CRUD, deterministic Markdown preview, and atomic idempotent execution engine.
// Every write runs inside Runtime.execute(); private notes are read strictly via caller-RLS loadReadableNote and
// private note IDs are masked in org-visible audit metadata.
import { sql } from 'kysely';
import {
  DEFAULT_TIME_ZONE,
  PROJECT_MILESTONE_NAME_MAX,
  PROJECT_MILESTONES_ACTIVE_MAX,
  PROJECT_NAME_MAX,
  SOP_PLAYBOOK_BOTTLENECKS_DEFAULT_RUNS,
  SOP_PLAYBOOK_BOTTLENECKS_MAX_RUNS,
  SOP_PLAYBOOK_LIST_LIMIT,
  SOP_PLAYBOOK_RUN_KEY_MAX,
  SOP_PLAYBOOK_RUNS_LIMIT,
  SOP_PLAYBOOK_STEP_CHECKLIST_ITEM_MAX,
  SOP_PLAYBOOK_STEP_CHECKLIST_MAX,
  SOP_PLAYBOOK_STEP_DESCRIPTION_MAX,
  SOP_PLAYBOOK_STEP_TITLE_MAX,
  SOP_PLAYBOOK_STEPS_MAX,
  SOP_PLAYBOOK_STEPS_MAX_BYTES,
  SOP_PLAYBOOK_TOP_BOTTLENECKS_MAX,
  auditValue,
  keyBetween,
  spreadKeys,
  tableWrite,
  todoDueInstant,
  zSopPlaybookArchiveInput,
  zSopPlaybookBottlenecksInput,
  zSopPlaybookCreateInput,
  zSopPlaybookListInput,
  zSopPlaybookPreviewFromNoteInput,
  zSopPlaybookRunNowInput,
  zSopPlaybookRunsInput,
  zSopPlaybookUpdateInput,
  type Note,
  type ProjectVisibility,
  type SopPlaybookAdvisorSourceNote,
  type SopPlaybookBottleneckSeverity,
  type SopPlaybookBottlenecksResult,
  type SopPlaybookCadence,
  type SopPlaybookListResult,
  type SopPlaybookMutateResult,
  type SopPlaybookPreviewFromNoteResult,
  type SopPlaybookRunNowResult,
  type SopPlaybookRunStatus,
  type SopPlaybookRunView,
  type SopPlaybookRunsResult,
  type SopPlaybookStep,
  type SopPlaybookStepBottleneck,
  type SopPlaybookStepView,
  type SopPlaybookView,
  type TaskChecklistStep,
} from '@ludy/kernel-contract';
import {
  addVietnamWorkingDays,
  computeNextSopPlaybookRunOn,
  extractScheduledPeriodLabel,
  isSopPlaybookRecurringCadence,
  parseSopMarkdownSteps,
} from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { loadProjectColumns, resolveTaskColumnId } from './columns.ts';
import { allocateProjectTaskNumbers } from './github.ts';
import { projectsManifest } from './manifest.ts';
import { nextMilestoneSortKey } from './milestones.ts';
import {
  READERS,
  WRITERS,
  assertCanManage,
  assertCanSetPrivateVisibility,
  assertNotArchived,
  canManageProject,
  loadProject,
  userOf,
  type ProjectRow,
  type Trx,
} from './shared.ts';
import { assertSeatsAllowed, loadReadableNote } from './tasks-from-note.ts';

const PLAYBOOK_TABLE = projectsManifest.tables.ludy_projects.sop_playbook;
const PLAYBOOK_RUN_TABLE = projectsManifest.tables.ludy_projects.sop_playbook_run;
const PLAYBOOK_CREATE_WRITE = [
  tableWrite(projectsManifest.tables, 'ludy_projects', 'sop_playbook', [
    'org_id',
    'source_note_id',
    'source_note_revision',
    'project_id',
    'name',
    'cadence',
    'schedule_config',
    'steps',
    'active',
    'next_run_on',
    'last_run_at',
    'created_by',
    'created_at',
    'updated_at',
  ]),
];
const PLAYBOOK_UPDATE_WRITE = [
  tableWrite(projectsManifest.tables, 'ludy_projects', 'sop_playbook', [
    'name',
    'project_id',
    'cadence',
    'schedule_config',
    'steps',
    'source_note_id',
    'source_note_revision',
    'active',
    'next_run_on',
    'updated_at',
  ]),
];
const PLAYBOOK_ARCHIVE_WRITE = [
  tableWrite(projectsManifest.tables, 'ludy_projects', 'sop_playbook', ['active', 'next_run_on', 'updated_at']),
];
const SOP_PLAYBOOK_WORKER_COMPONENT = 'worker:projects-sop-playbook';
const DEFAULT_LIST_LIMIT = 50;
const DEFAULT_RUNS_LIMIT = 50;

interface RawPlaybookRow {
  id: string;
  source_note_id: string | null;
  source_note_revision: number | null;
  project_id: string | null;
  name: string;
  cadence: SopPlaybookCadence;
  schedule_config: unknown;
  steps: unknown;
  active: boolean;
  next_run_on: string | null;
  last_run_at: Date | string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface RawRunRow {
  id: string;
  playbook_id: string;
  run_key: string;
  target_project_id: string;
  milestone_id: string | null;
  status: string;
  started_at: Date | string;
  completed_at: Date | string | null;
  task_count: number;
  done_task_count: number;
  late_task_count: number;
}

interface LiveRunCounts {
  taskCount: number;
  doneTaskCount: number;
  lateTaskCount: number;
}

function toIso(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toIsoRequired(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

async function queryVnToday(trx: Trx): Promise<string> {
  const { rows } = await sql<{ today_vn: string }>`
    SELECT (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS today_vn`.execute(trx);
  if (rows[0]?.today_vn) return rows[0].today_vn;
  const nowVn = new Date(Date.now() + 7 * 60 * 60 * 1000);
  const y = String(nowVn.getUTCFullYear()).padStart(4, '0');
  const m = String(nowVn.getUTCMonth() + 1).padStart(2, '0');
  const d = String(nowVn.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function normalizeStepInput(step: SopPlaybookStep): SopPlaybookStepView {
  const title = step.title.trim().slice(0, SOP_PLAYBOOK_STEP_TITLE_MAX);
  const rawDesc = step.description?.trim() ?? '';
  const description = rawDesc.length > 0 ? rawDesc.slice(0, SOP_PLAYBOOK_STEP_DESCRIPTION_MAX) : null;
  const relativeWorkingDays = Math.max(-365, Math.min(365, Math.trunc(step.relativeWorkingDays ?? 0)));
  const checklistItems: string[] = [];
  for (const item of step.checklistItems ?? []) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    checklistItems.push(trimmed.slice(0, SOP_PLAYBOOK_STEP_CHECKLIST_ITEM_MAX));
    if (checklistItems.length >= SOP_PLAYBOOK_STEP_CHECKLIST_MAX) break;
  }
  return {
    title,
    description,
    relativeWorkingDays,
    checklistItems,
    defaultAssigneePositionId: step.defaultAssigneePositionId ?? null,
  };
}

export function parseStoredSteps(raw: unknown): SopPlaybookStepView[] {
  if (!Array.isArray(raw)) return [];
  const out: SopPlaybookStepView[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.title !== 'string' || obj.title.trim().length === 0) continue;
    const description =
      typeof obj.description === 'string' && obj.description.trim().length > 0 ? obj.description : null;
    const relativeWorkingDays =
      typeof obj.relativeWorkingDays === 'number' && Number.isFinite(obj.relativeWorkingDays)
        ? Math.max(-365, Math.min(365, Math.trunc(obj.relativeWorkingDays)))
        : 0;
    const checklistItems = Array.isArray(obj.checklistItems)
      ? obj.checklistItems.filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
      : [];
    const defaultAssigneePositionId =
      typeof obj.defaultAssigneePositionId === 'string' && obj.defaultAssigneePositionId.length > 0
        ? obj.defaultAssigneePositionId
        : null;
    out.push({
      title: obj.title,
      description,
      relativeWorkingDays,
      checklistItems,
      defaultAssigneePositionId,
    });
    if (out.length >= SOP_PLAYBOOK_STEPS_MAX) break;
  }
  return out;
}

function parseScheduleConfig(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return {};
}

function assertOrgManager(ctx: { role: QueryContext['role'] }): void {
  if (ctx.role !== 'owner' && ctx.role !== 'admin') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên mới quản lý được quy trình SOP cấp công ty',
    );
  }
}

async function assertOrgPositionsActive(
  trx: Trx,
  orgId: string,
  positionIds: readonly string[],
): Promise<void> {
  const unique = [...new Set(positionIds)];
  if (unique.length === 0) return;
  const rows = await trx
    .selectFrom('ludy_kernel.position')
    .select('id')
    .where('org_id', '=', orgId)
    .where('status', '=', 'active')
    .where('id', 'in', unique)
    .execute();
  if (rows.length !== unique.length) {
    throw new DomainError('VALIDATION', 422, 'Vị trí phụ trách mặc định phải đang hoạt động trong công ty');
  }
}

async function validateStepSeats(
  trx: Trx,
  orgId: string,
  projectId: string | null,
  steps: readonly SopPlaybookStepView[],
): Promise<void> {
  const seatIds = [
    ...new Set(
      steps
        .map((s) => s.defaultAssigneePositionId)
        .filter((id): id is string => id !== null),
    ),
  ];
  if (seatIds.length === 0) return;
  if (projectId !== null) {
    await assertSeatsAllowed(trx, orgId, projectId, seatIds);
  } else {
    await assertOrgPositionsActive(trx, orgId, seatIds);
  }
}

async function loadPlaybookRow(
  trx: Trx,
  orgId: string,
  playbookId: string,
  lock: boolean,
): Promise<RawPlaybookRow> {
  let query = trx
    .selectFrom('ludy_projects.sop_playbook')
    .select([
      'id',
      'source_note_id',
      'source_note_revision',
      'project_id',
      'name',
      'cadence',
      'schedule_config',
      'steps',
      'active',
      'next_run_on',
      'last_run_at',
      'created_by',
      'created_at',
      'updated_at',
    ])
    .where('org_id', '=', orgId)
    .where('id', '=', playbookId);
  if (lock) query = query.forUpdate();
  const row = await query.executeTakeFirst();
  if (!row) {
    throw new DomainError('SOP_PLAYBOOK_NOT_FOUND', 404, 'Không tìm thấy quy trình SOP này');
  }
  return row;
}

async function loadLiveCountsByMilestone(
  trx: Trx,
  orgId: string,
  milestoneIds: readonly string[],
): Promise<Map<string, LiveRunCounts>> {
  const unique = [...new Set(milestoneIds)];
  const map = new Map<string, LiveRunCounts>();
  if (unique.length === 0) return map;

  const { rows } = await sql<{
    milestone_id: string;
    task_count: number;
    done_task_count: number;
    late_task_count: number;
  }>`
    SELECT
      pt.milestone_id,
      pg_catalog.count(*)::int AS task_count,
      pg_catalog.count(*) FILTER (WHERE t.status = 'done')::int AS done_task_count,
      pg_catalog.count(*) FILTER (
        WHERE t.status NOT IN ('done', 'cancelled')
          AND t.due IS NOT NULL
          AND t.due < pg_catalog.now()
      )::int AS late_task_count
    FROM ludy_projects.project_task pt
    JOIN ludy_kernel.task t
      ON t.org_id = pt.org_id
     AND t.id = pt.task_id
    WHERE pt.org_id = ${orgId}::uuid
      AND pt.milestone_id = ANY(${unique}::uuid[])
    GROUP BY pt.milestone_id`.execute(trx);

  for (const row of rows) {
    map.set(row.milestone_id, {
      taskCount: Number(row.task_count ?? 0),
      doneTaskCount: Number(row.done_task_count ?? 0),
      lateTaskCount: Number(row.late_task_count ?? 0),
    });
  }
  return map;
}

function serializeValidatedSteps(steps: readonly SopPlaybookStepView[]): string {
  const json = JSON.stringify(steps);
  if (Buffer.byteLength(json, 'utf8') > SOP_PLAYBOOK_STEPS_MAX_BYTES) {
    throw new DomainError(
      'VALIDATION',
      422,
      'Danh sách bước quy trình SOP vượt quá dung lượng tối đa cho phép (128 KB)',
    );
  }
  return json;
}

function toRunView(row: RawRunRow, liveCounts?: LiveRunCounts): SopPlaybookRunView {
  const resolved = liveCounts ?? (row.milestone_id !== null ? { taskCount: 0, doneTaskCount: 0, lateTaskCount: 0 } : undefined);
  const taskCount = resolved ? resolved.taskCount : Number(row.task_count ?? 0);
  const doneTaskCount = Math.min(taskCount, resolved ? resolved.doneTaskCount : Number(row.done_task_count ?? 0));
  const lateTaskCount = Math.min(taskCount, resolved ? resolved.lateTaskCount : Number(row.late_task_count ?? 0));
  return {
    id: row.id,
    playbookId: row.playbook_id,
    runKey: row.run_key,
    targetProjectId: row.target_project_id,
    milestoneId: row.milestone_id,
    status: row.status as SopPlaybookRunStatus,
    startedAt: toIsoRequired(row.started_at),
    completedAt: toIso(row.completed_at),
    taskCount,
    doneTaskCount,
    lateTaskCount,
  };
}

function toPlaybookView(
  row: RawPlaybookRow,
  canManage: boolean,
  latestRun: SopPlaybookRunView | null,
): SopPlaybookView {
  return {
    id: row.id,
    sourceNoteId: row.source_note_id,
    sourceNoteRevision: row.source_note_revision,
    projectId: row.project_id,
    name: row.name,
    cadence: row.cadence as SopPlaybookCadence,
    scheduleConfig: parseScheduleConfig(row.schedule_config),
    steps: parseStoredSteps(row.steps),
    active: row.active,
    nextRunOn: row.next_run_on,
    lastRunAt: toIso(row.last_run_at),
    createdBy: row.created_by,
    createdAt: toIsoRequired(row.created_at),
    updatedAt: toIsoRequired(row.updated_at),
    canManage,
    latestRun,
  };
}

function buildRunMilestoneName(
  baseName: string,
  activeNamesLower: ReadonlySet<string>,
): string {
  const cleaned = baseName.trim().normalize('NFC').slice(0, PROJECT_MILESTONE_NAME_MAX);
  if (!activeNamesLower.has(cleaned.toLowerCase())) return cleaned;
  for (let n = 2; n <= PROJECT_MILESTONES_ACTIVE_MAX + 2; n += 1) {
    const suffix = ` #${n}`;
    const maxBase = Math.max(1, PROJECT_MILESTONE_NAME_MAX - suffix.length);
    const candidate = `${cleaned.slice(0, maxBase).trimEnd()}${suffix}`;
    if (!activeNamesLower.has(candidate.toLowerCase())) return candidate;
  }
  const fallbackSuffix = ` #${PROJECT_MILESTONES_ACTIVE_MAX + 3}`;
  return `${cleaned.slice(0, Math.max(1, PROJECT_MILESTONE_NAME_MAX - fallbackSuffix.length)).trimEnd()}${fallbackSuffix}`;
}

function parseStepsFromNoteBody(body: string, existingSteps?: readonly SopPlaybookStepView[]): SopPlaybookStepView[] {
  const parsed = parseSopMarkdownSteps(body);
  if (parsed.steps.length === 0) {
    throw new DomainError(
      'SOP_PLAYBOOK_NO_STEPS',
      422,
      'Ghi chú SOP chưa có danh sách bước công việc (- [ ], đánh số 1. hoặc tiêu đề ##) để chuyển thành quy trình',
    );
  }
  const existingAssigneeByTitle = new Map<string, string>();
  if (existingSteps) {
    for (const s of existingSteps) {
      if (s.defaultAssigneePositionId) {
        existingAssigneeByTitle.set(s.title.trim().toLowerCase(), s.defaultAssigneePositionId);
      }
    }
  }
  return parsed.steps.map((s) => ({
    title: s.title,
    description: s.description,
    relativeWorkingDays: s.relativeWorkingDays,
    checklistItems: s.checklistItems,
    defaultAssigneePositionId: existingAssigneeByTitle.get(s.title.trim().toLowerCase()) ?? null,
  }));
}

async function resolveExecutablePositionSet(
  trx: Trx,
  orgId: string,
  targetProject: { id: string | null; visibility: ProjectVisibility },
  creatorUserId: string | null,
  requestedPositionIds: readonly string[],
): Promise<Set<string>> {
  const uniqueSorted = [...new Set(requestedPositionIds)].sort();
  if (uniqueSorted.length === 0) return new Set();

  // Lock referenced positions in canonical ascending UUID order BEFORE task creation
  // to prevent multi-position deadlocks (40P01) across concurrent playbook runs and task commands.
  const positions = await trx
    .selectFrom('ludy_kernel.position')
    .select(['id', 'holder_user_id', 'status'])
    .where('org_id', '=', orgId)
    .where('id', 'in', uniqueSorted)
    .orderBy('id', 'asc')
    .forUpdate()
    .execute();

  const activePositions = positions.filter((p) => p.status === 'active');

  if (targetProject.visibility !== 'private') {
    return new Set(activePositions.map((p) => p.id));
  }

  // On private projects, never assign tasks to a position held by a user who is not a member of the project.
  if (targetProject.id === null) {
    return new Set(
      activePositions
        .filter((p) => creatorUserId !== null && p.holder_user_id === creatorUserId)
        .map((p) => p.id),
    );
  }
  const members = await trx
    .selectFrom('ludy_projects.project_member')
    .select('user_id')
    .where('org_id', '=', orgId)
    .where('project_id', '=', targetProject.id)
    .execute();
  const memberSet = new Set(members.map((m) => m.user_id));
  return new Set(
    activePositions
      .filter((p) => p.holder_user_id !== null && memberSet.has(p.holder_user_id))
      .map((p) => p.id),
  );
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export const sopPlaybookPreviewFromNote = defineQuery({
  name: 'projects.sop_playbook.preview_from_note',
  input: zSopPlaybookPreviewFromNoteInput,
  access: READERS,
  handler: async (ctx, input): Promise<SopPlaybookPreviewFromNoteResult> => {
    userOf(ctx.actor);
    const note = await loadReadableNote(ctx, input.noteId);
    const baseDateOn = input.baseDateOn ?? (await queryVnToday(ctx.trx));
    const parsed = parseSopMarkdownSteps(note.body);
    return {
      noteId: note.id,
      title: note.title,
      revision: note.revision,
      isPrivateNote: note.visibility === 'private',
      baseDateOn,
      strategy: parsed.strategy,
      steps: parsed.steps.map((step) => ({
        title: step.title,
        description: step.description,
        relativeWorkingDays: step.relativeWorkingDays,
        checklistItems: step.checklistItems,
        defaultAssigneePositionId: null,
        sectionTitle: step.sectionTitle,
        dueOn: addVietnamWorkingDays(baseDateOn, step.relativeWorkingDays),
      })),
      truncated: parsed.truncated,
    };
  },
});

async function loadReadableSourceNoteOrNull(
  ctx: Pick<CommandContext, 'installed' | 'query'>,
  noteId: string | null,
): Promise<Note | null> {
  if (noteId === null || !ctx.installed('notes')) {
    return null;
  }
  try {
    const answer = await ctx.query<Note>('notes.note.get', { noteId });
    return answer.status === 'ok' ? answer.value : null;
  } catch (error) {
    if (error instanceof DomainError && (error.status === 404 || error.code === 'MODULE_OFF')) {
      return null;
    }
    throw error;
  }
}

async function canCallerReadSourceNote(
  ctx: Pick<CommandContext, 'installed' | 'query'>,
  noteId: string | null,
): Promise<boolean> {
  return (await loadReadableSourceNoteOrNull(ctx, noteId)) !== null;
}

async function maskUnreadableSourceNote(
  ctx: Pick<CommandContext, 'installed' | 'query'>,
  row: RawPlaybookRow,
): Promise<RawPlaybookRow> {
  if (row.source_note_id === null) {
    return row;
  }
  const readable = await canCallerReadSourceNote(ctx, row.source_note_id);
  return readable ? row : { ...row, source_note_id: null, source_note_revision: null };
}

export const sopPlaybookList = defineQuery({
  name: 'projects.sop_playbook.list',
  input: zSopPlaybookListInput,
  access: READERS,
  handler: async (ctx, input): Promise<SopPlaybookListResult> => {
    const userId = userOf(ctx.actor);
    const limit = Math.min(input.limit ?? DEFAULT_LIST_LIMIT, SOP_PLAYBOOK_LIST_LIMIT);

    // Prevent private-note existence oracle: verify caller readability of input.sourceNoteId
    // under caller RLS BEFORE filtering ludy_projects.sop_playbook by source_note_id.
    let preverifiedSourceNoteId: string | null = null;
    if (input.sourceNoteId !== undefined) {
      const readable = await canCallerReadSourceNote(ctx, input.sourceNoteId);
      if (!readable) {
        return { playbooks: [] };
      }
      preverifiedSourceNoteId = input.sourceNoteId;
    }

    let q = ctx.trx
      .selectFrom('ludy_projects.sop_playbook')
      .select([
        'id',
        'source_note_id',
        'source_note_revision',
        'project_id',
        'name',
        'cadence',
        'schedule_config',
        'steps',
        'active',
        'next_run_on',
        'last_run_at',
        'created_by',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId);

    if (input.projectId !== undefined) {
      q = q.where('project_id', '=', input.projectId);
    }
    if (input.sourceNoteId !== undefined) {
      q = q.where('source_note_id', '=', input.sourceNoteId);
    }
    if (!input.includeArchived) {
      q = q.where('active', '=', true);
    }

    const rows = await q
      .orderBy('active', 'desc')
      .orderBy('updated_at', 'desc')
      .orderBy('id', 'desc')
      .limit(limit)
      .execute();

    if (rows.length === 0) {
      return { playbooks: [] };
    }

    const playbookIds = rows.map((r) => r.id);
    const projectIds = [
      ...new Set(rows.map((r) => r.project_id).filter((id): id is string => id !== null)),
    ];

    const [projectOwnerRows, latestRunResult] = await Promise.all([
      projectIds.length > 0
        ? ctx.trx
            .selectFrom('ludy_projects.project')
            .select(['id', 'owner_user_id'])
            .where('org_id', '=', ctx.orgId)
            .where('id', 'in', projectIds)
            .execute()
        : Promise.resolve<Array<{ id: string; owner_user_id: string | null }>>([]),
      sql<RawRunRow>`
        SELECT DISTINCT ON (r.playbook_id)
          r.id,
          r.playbook_id,
          r.run_key,
          r.target_project_id,
          r.milestone_id,
          r.status,
          r.started_at,
          r.completed_at,
          r.task_count,
          r.done_task_count,
          r.late_task_count
        FROM ludy_projects.sop_playbook_run r
        WHERE r.org_id = ${ctx.orgId}::uuid
          AND r.playbook_id = ANY(${playbookIds}::uuid[])
        ORDER BY r.playbook_id, r.started_at DESC, r.id DESC`.execute(ctx.trx),
    ]);

    const ownerByProjectId = new Map(projectOwnerRows.map((p) => [p.id, p.owner_user_id]));
    const milestoneIds = latestRunResult.rows
      .map((r) => r.milestone_id)
      .filter((id): id is string => id !== null);
    const liveCountsByMilestone = await loadLiveCountsByMilestone(ctx.trx, ctx.orgId, milestoneIds);

    const latestRunByPlaybook = new Map<string, SopPlaybookRunView>();
    for (const runRow of latestRunResult.rows) {
      const liveCounts = runRow.milestone_id ? liveCountsByMilestone.get(runRow.milestone_id) : undefined;
      latestRunByPlaybook.set(runRow.playbook_id, toRunView(runRow, liveCounts));
    }

    // Mask sourceNoteId/sourceNoteRevision if the caller cannot read the linked note under caller RLS
    // (for example, after a private project becomes org-visible or another private-project member views the list).
    const uniqueSourceNoteIds = [
      ...new Set(rows.map((r) => r.source_note_id).filter((id): id is string => id !== null)),
    ];
    const readableSourceNoteIds = new Set<string>();
    if (preverifiedSourceNoteId !== null) {
      readableSourceNoteIds.add(preverifiedSourceNoteId);
    }
    if (uniqueSourceNoteIds.length > 0 && ctx.installed('notes')) {
      for (const noteId of uniqueSourceNoteIds) {
        if (readableSourceNoteIds.has(noteId)) continue;
        if (await canCallerReadSourceNote(ctx, noteId)) {
          readableSourceNoteIds.add(noteId);
        }
      }
    }

    const isOrgAdmin = ctx.role === 'owner' || ctx.role === 'admin';
    return {
      playbooks: rows.map((row) => {
        const canManage =
          row.project_id !== null
            ? canManageProject(ctx.role, userId, ownerByProjectId.get(row.project_id) ?? null)
            : isOrgAdmin;
        const canSeeSourceNote = row.source_note_id !== null && readableSourceNoteIds.has(row.source_note_id);
        const maskedRow: RawPlaybookRow = canSeeSourceNote
          ? row
          : { ...row, source_note_id: null, source_note_revision: null };
        return toPlaybookView(maskedRow, canManage, latestRunByPlaybook.get(row.id) ?? null);
      }),
    };
  },
});

export const sopPlaybookRuns = defineQuery({
  name: 'projects.sop_playbook.runs',
  input: zSopPlaybookRunsInput,
  access: READERS,
  handler: async (ctx, input): Promise<SopPlaybookRunsResult> => {
    userOf(ctx.actor);
    const playbook = await loadPlaybookRow(ctx.trx, ctx.orgId, input.playbookId, false);
    const limit = Math.min(input.limit ?? DEFAULT_RUNS_LIMIT, SOP_PLAYBOOK_RUNS_LIMIT);

    const runRows = await ctx.trx
      .selectFrom('ludy_projects.sop_playbook_run')
      .select([
        'id',
        'playbook_id',
        'run_key',
        'target_project_id',
        'milestone_id',
        'status',
        'started_at',
        'completed_at',
        'task_count',
        'done_task_count',
        'late_task_count',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('playbook_id', '=', playbook.id)
      .orderBy('started_at', 'desc')
      .orderBy('id', 'desc')
      .limit(limit)
      .execute();

    const milestoneIds = runRows
      .map((r) => r.milestone_id)
      .filter((id): id is string => id !== null);
    const liveCountsByMilestone = await loadLiveCountsByMilestone(ctx.trx, ctx.orgId, milestoneIds);

    return {
      playbookId: playbook.id,
      runs: runRows.map((row) =>
        toRunView(row, row.milestone_id ? liveCountsByMilestone.get(row.milestone_id) : undefined),
      ),
    };
  },
});

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export const sopPlaybookCreate = defineCommand({
  name: 'projects.sop_playbook.create',
  input: zSopPlaybookCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: PLAYBOOK_CREATE_WRITE,
  handler: async (ctx, input): Promise<SopPlaybookMutateResult> => {
    const userId = userOf(ctx.actor);
    const projectId = input.projectId ?? null;
    let boundProjectVisibility: ProjectVisibility = 'org';

    if (projectId !== null) {
      const project = await loadProject(ctx.trx, ctx.orgId, projectId, true);
      assertNotArchived(project);
      assertCanManage(ctx, project, userId);
      boundProjectVisibility = project.visibility;
    } else {
      assertOrgManager(ctx);
    }

    let sourceNote: Note | null = null;
    if (input.sourceNoteId !== undefined && input.sourceNoteId !== null) {
      sourceNote = await loadReadableNote(ctx, input.sourceNoteId);
    }

    const normalizedSteps: SopPlaybookStepView[] =
      input.steps !== undefined && input.steps.length > 0
        ? input.steps.map(normalizeStepInput)
        : parseStepsFromNoteBody(sourceNote!.body);
    const serializedSteps = serializeValidatedSteps(normalizedSteps);

    await validateStepSeats(ctx.trx, ctx.orgId, projectId, normalizedSteps);

    // Never persist a private note's UUID/revision on an org-visible playbook (org readers would see it in list/offboarding).
    const persistSourceNoteRef =
      sourceNote !== null && (sourceNote.visibility !== 'private' || boundProjectVisibility === 'private');

    const createScheduleConfig = input.scheduleConfig ?? {};
    const resolvedCreateNextRunOn =
      !isSopPlaybookRecurringCadence(input.cadence) || createScheduleConfig.autoRun === false
        ? null
        : input.nextRunOn !== undefined
          ? input.nextRunOn
          : createScheduleConfig.autoRun === true
            ? computeNextSopPlaybookRunOn(input.cadence, createScheduleConfig, await queryVnToday(ctx.trx), {
                strictAfter: false,
              })
            : null;

    const inserted = await ctx.trx
      .insertInto('ludy_projects.sop_playbook')
      .values({
        org_id: ctx.orgId,
        source_note_id: persistSourceNoteRef ? sourceNote!.id : null,
        source_note_revision: persistSourceNoteRef ? sourceNote!.revision : null,
        project_id: projectId,
        name: input.name.trim(),
        cadence: input.cadence,
        schedule_config: JSON.stringify(createScheduleConfig),
        steps: serializedSteps,
        active: true,
        next_run_on: resolvedCreateNextRunOn,
        last_run_at: null,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning([
        'id',
        'source_note_id',
        'source_note_revision',
        'project_id',
        'name',
        'cadence',
        'schedule_config',
        'steps',
        'active',
        'next_run_on',
        'last_run_at',
        'created_by',
        'created_at',
        'updated_at',
      ])
      .executeTakeFirstOrThrow();

    ctx.audit({
      playbookId: inserted.id,
      projectId,
      name: auditValue(PLAYBOOK_TABLE, 'name', inserted.name),
      cadence: inserted.cadence,
      stepCount: normalizedSteps.length,
      ...(sourceNote === null
        ? {}
        : sourceNote.visibility === 'private'
          ? { sourceNote: 'private' as const }
          : { sourceNoteId: sourceNote.id }),
    });

    await ctx.emit('projects.sop_playbook.created', {
      playbookId: inserted.id,
      projectId,
      cadence: inserted.cadence,
    });
    await ctx.activity('projects.sop_playbook', inserted.id, 'projects.sop_playbook.created', 'Tạo quy trình SOP tự động');

    return {
      playbook: toPlaybookView(inserted, true, null),
    };
  },
});

export const sopPlaybookUpdate = defineCommand({
  name: 'projects.sop_playbook.update',
  input: zSopPlaybookUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: PLAYBOOK_UPDATE_WRITE,
  handler: async (ctx, input): Promise<SopPlaybookMutateResult> => {
    const userId = userOf(ctx.actor);
    if (input.syncFromSourceNote === true && input.steps !== undefined) {
      throw new DomainError(
        'VALIDATION',
        422,
        'Không thể vừa đồng bộ từ ghi chú nguồn vừa gửi danh sách bước thủ công trong cùng một lần cập nhật',
      );
    }
    const existing = await loadPlaybookRow(ctx.trx, ctx.orgId, input.playbookId, true);

    const effectiveProjectId = input.projectId !== undefined ? input.projectId : existing.project_id;
    const isDeactivatingOrUnbindingOnly =
      input.active === false || (input.projectId !== undefined && input.projectId !== existing.project_id);

    if (existing.project_id !== null) {
      const currentProject = await loadProject(ctx.trx, ctx.orgId, existing.project_id, false);
      assertCanManage(ctx, currentProject, userId);
      if (!isDeactivatingOrUnbindingOnly) {
        assertNotArchived(currentProject);
      }
    } else {
      assertOrgManager(ctx);
    }

    let movedToOrgVisible = false;
    if (input.projectId !== undefined && input.projectId !== existing.project_id) {
      if (effectiveProjectId !== null) {
        const nextProject = await loadProject(ctx.trx, ctx.orgId, effectiveProjectId, true);
        assertNotArchived(nextProject);
        assertCanManage(ctx, nextProject, userId);
        movedToOrgVisible = nextProject.visibility !== 'private';
      } else {
        assertOrgManager(ctx);
        movedToOrgVisible = true;
      }
    }

    let syncedNote: Note | null = null;
    let nextSteps = parseStoredSteps(existing.steps);
    let nextSourceNoteId = existing.source_note_id;
    let nextSourceNoteRevision = existing.source_note_revision;

    if (movedToOrgVisible && nextSourceNoteId !== null) {
      // Do not expose a private or unverified source note UUID when moving a playbook from a private project to an org-visible scope.
      if (!ctx.installed('notes')) {
        nextSourceNoteId = null;
        nextSourceNoteRevision = null;
      } else {
        try {
          const noteCheck = await ctx.query<Note>('notes.note.get', { noteId: nextSourceNoteId });
          if (noteCheck.status !== 'ok' || noteCheck.value.visibility === 'private') {
            nextSourceNoteId = null;
            nextSourceNoteRevision = null;
          }
        } catch {
          nextSourceNoteId = null;
          nextSourceNoteRevision = null;
        }
      }
    }

    if (input.syncFromSourceNote === true) {
      const noSyncableSourceNoteError = () =>
        new DomainError('VALIDATION', 422, 'Quy trình SOP này chưa gắn với ghi chú nguồn hợp lệ để đồng bộ');
      if (existing.source_note_id === null || !ctx.installed('notes')) {
        throw noSyncableSourceNoteError();
      }
      try {
        syncedNote = await loadReadableNote(ctx, existing.source_note_id);
      } catch (error) {
        // Return the exact same error as source_note_id === null so callers cannot probe
        // whether a playbook holds an unreadable private note ID.
        if (error instanceof DomainError && (error.status === 404 || error.code === 'MODULE_OFF')) {
          throw noSyncableSourceNoteError();
        }
        throw error;
      }
      nextSteps = parseStepsFromNoteBody(syncedNote.body, nextSteps);
      nextSourceNoteRevision = nextSourceNoteId !== null ? syncedNote.revision : null;
    }

    if (input.steps !== undefined) {
      nextSteps = input.steps.map(normalizeStepInput);
    }

    const serializedSteps = serializeValidatedSteps(nextSteps);

    if (input.steps !== undefined || input.syncFromSourceNote === true || input.projectId !== undefined) {
      await validateStepSeats(ctx.trx, ctx.orgId, effectiveProjectId, nextSteps);
    }

    const nextActive = input.active !== undefined ? input.active : existing.active;
    const nextCadence = input.cadence !== undefined ? input.cadence : existing.cadence;
    const nextScheduleConfig =
      input.scheduleConfig !== undefined ? input.scheduleConfig : parseScheduleConfig(existing.schedule_config);
    const scheduleAutoDisabled =
      !nextActive || !isSopPlaybookRecurringCadence(nextCadence) || nextScheduleConfig.autoRun === false;
    const shouldRecomputeNextRun =
      input.cadence !== undefined ||
      input.scheduleConfig !== undefined ||
      (!existing.active && nextActive);
    const nextRunOn = scheduleAutoDisabled
      ? null
      : input.nextRunOn !== undefined
        ? input.nextRunOn
        : shouldRecomputeNextRun && nextScheduleConfig.autoRun === true
          ? computeNextSopPlaybookRunOn(nextCadence, nextScheduleConfig, await queryVnToday(ctx.trx), {
              strictAfter: false,
            })
          : existing.next_run_on;

    const updated = await ctx.trx
      .updateTable('ludy_projects.sop_playbook')
      .set({
        name: input.name !== undefined ? input.name.trim() : existing.name,
        project_id: effectiveProjectId,
        cadence: nextCadence,
        schedule_config: JSON.stringify(nextScheduleConfig),
        steps: serializedSteps,
        source_note_id: nextSourceNoteId,
        source_note_revision: nextSourceNoteRevision,
        active: nextActive,
        next_run_on: nextRunOn,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returning([
        'id',
        'source_note_id',
        'source_note_revision',
        'project_id',
        'name',
        'cadence',
        'schedule_config',
        'steps',
        'active',
        'next_run_on',
        'last_run_at',
        'created_by',
        'created_at',
        'updated_at',
      ])
      .executeTakeFirstOrThrow();

    ctx.audit({
      playbookId: updated.id,
      projectId: updated.project_id,
      name: auditValue(PLAYBOOK_TABLE, 'name', updated.name),
      cadence: updated.cadence,
      active: updated.active,
      stepCount: nextSteps.length,
      syncedFromSourceNote: syncedNote !== null,
      ...(syncedNote === null
        ? {}
        : syncedNote.visibility === 'private'
          ? { sourceNote: 'private' as const }
          : { sourceNoteId: syncedNote.id }),
    });

    await ctx.emit('projects.sop_playbook.updated', {
      playbookId: updated.id,
      projectId: updated.project_id,
    });
    await ctx.activity('projects.sop_playbook', updated.id, 'projects.sop_playbook.updated', 'Cập nhật quy trình SOP');

    const visibleUpdated =
      syncedNote !== null && updated.source_note_id === syncedNote.id
        ? updated
        : await maskUnreadableSourceNote(ctx, updated);
    return {
      playbook: toPlaybookView(visibleUpdated, true, null),
    };
  },
});

export const sopPlaybookArchive = defineCommand({
  name: 'projects.sop_playbook.archive',
  input: zSopPlaybookArchiveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: PLAYBOOK_ARCHIVE_WRITE,
  handler: async (ctx, input): Promise<SopPlaybookMutateResult> => {
    const userId = userOf(ctx.actor);
    const existing = await loadPlaybookRow(ctx.trx, ctx.orgId, input.playbookId, true);

    if (existing.project_id !== null) {
      const project = await loadProject(ctx.trx, ctx.orgId, existing.project_id, false);
      assertCanManage(ctx, project, userId);
    } else {
      assertOrgManager(ctx);
    }

    const archived = await ctx.trx
      .updateTable('ludy_projects.sop_playbook')
      .set({
        active: false,
        next_run_on: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returning([
        'id',
        'source_note_id',
        'source_note_revision',
        'project_id',
        'name',
        'cadence',
        'schedule_config',
        'steps',
        'active',
        'next_run_on',
        'last_run_at',
        'created_by',
        'created_at',
        'updated_at',
      ])
      .executeTakeFirstOrThrow();

    ctx.audit({
      playbookId: archived.id,
      projectId: archived.project_id,
      active: false,
    });

    await ctx.emit('projects.sop_playbook.archived', {
      playbookId: archived.id,
      projectId: archived.project_id,
    });
    await ctx.activity('projects.sop_playbook', archived.id, 'projects.sop_playbook.archived', 'Lưu trữ quy trình SOP');

    const visibleArchived = await maskUnreadableSourceNote(ctx, archived);
    return {
      playbook: toPlaybookView(visibleArchived, true, null),
    };
  },
});

async function createKernelTaskForPlaybookStep(
  ctx: CommandContext,
  isSystem: boolean,
  params: {
    playbookId: string;
    title: string;
    description: string | null;
    assigneePositionId: string | null;
    dueIso: string;
    checklist: TaskChecklistStep[];
  },
): Promise<string> {
  if (!isSystem) {
    const created = await ctx.run<{ taskId: string }>('kernel.task.create', {
      title: params.title,
      ...(params.description !== null ? { description: params.description } : {}),
      assigneePositionId: params.assigneePositionId,
      due: params.dueIso,
      ...(params.checklist.length > 0 ? { checklist: params.checklist } : {}),
    });
    return created.taskId;
  }

  const inserted = await ctx.trx
    .insertInto('ludy_kernel.task')
    .values({
      org_id: ctx.orgId,
      title: params.title,
      description: params.description,
      assignee_position_id: params.assigneePositionId,
      legal_entity_id: null,
      status: 'todo',
      due: new Date(params.dueIso),
      checklist: JSON.stringify(params.checklist),
      source: 'schedule',
      source_ref: JSON.stringify({
        type: 'projects.sop_playbook',
        id: params.playbookId,
      }),
      created_by_type: 'system',
      tainted: false,
      created_at: ctx.now,
      updated_at: ctx.now,
    })
    .returning('id')
    .executeTakeFirstOrThrow();

  return inserted.id;
}

export async function executeSopPlaybookRun(
  ctx: CommandContext,
  input: (typeof zSopPlaybookRunNowInput)['_output'],
  options: { skipAdvisoryLock?: boolean; skipAudit?: boolean } = {},
): Promise<SopPlaybookRunNowResult> {
    let userId: string | null = null;
    let isSystem = false;
    if (ctx.actor.type === 'system') {
      if (ctx.actor.component !== SOP_PLAYBOOK_WORKER_COMPONENT) {
        throw new DomainError('FORBIDDEN', 403, 'Không có quyền chạy tự động quy trình SOP');
      }
      isSystem = true;
    } else {
      userId = userOf(ctx.actor);
    }

    const todayVn = await queryVnToday(ctx.trx);
    const baseDateOn = input.baseDateOn ?? todayVn;
    const runKey = (input.runKey?.trim() || `manual:${baseDateOn}`).slice(0, SOP_PLAYBOOK_RUN_KEY_MAX);

    // Serialize concurrent runs for the same (org, playbook, run_key) before row locking.
    if (!options.skipAdvisoryLock) {
      await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`projects.sop_playbook.run:${ctx.orgId}:${input.playbookId}:${runKey}`}, 0))`.execute(
        ctx.trx,
      );
    }

    const playbook = await loadPlaybookRow(ctx.trx, ctx.orgId, input.playbookId, true);
    if (!playbook.active) {
      throw new DomainError('SOP_PLAYBOOK_INACTIVE', 409, 'Quy trình SOP đã tạm dừng hoặc lưu trữ');
    }

    const scheduleConfig = parseScheduleConfig(playbook.schedule_config);
    let nextScheduledRunOn: string | null = null;
    if (isSystem) {
      if (!isSopPlaybookRecurringCadence(playbook.cadence) || scheduleConfig.autoRun === false) {
        throw new DomainError('SOP_PLAYBOOK_PAUSED', 409, 'Quy trình SOP đã tạm dừng lịch chạy tự động');
      }
      const advanceAnchor =
        playbook.next_run_on !== null && playbook.next_run_on > todayVn
          ? playbook.next_run_on
          : todayVn;
      nextScheduledRunOn = computeNextSopPlaybookRunOn(playbook.cadence, scheduleConfig, advanceAnchor, {
        strictAfter: true,
      });
    }

    // Pre-check target project authorization without locking ludy_projects.project so kernel.task.create
    // keeps the global position -> project lock order.
    let previewTargetProject: Pick<ProjectRow, 'id' | 'visibility'> | null = null;
    if (playbook.project_id !== null) {
      if (input.targetProjectId !== undefined && input.targetProjectId !== playbook.project_id) {
        throw new DomainError('VALIDATION', 422, 'Quy trình này đã gắn cố định với một dự án khác');
      }
      const boundProject = await loadProject(ctx.trx, ctx.orgId, playbook.project_id, false);
      assertNotArchived(boundProject);
      if (!isSystem) {
        assertCanManage(ctx, boundProject, userId!);
      }
      previewTargetProject = boundProject;
    } else {
      if (!isSystem) {
        assertOrgManager(ctx);
      }
      if (input.targetProjectId !== undefined) {
        if (isSystem) {
          throw new DomainError(
            'FORBIDDEN',
            403,
            'Tác vụ tự động không được chỉ định dự án đích tùy ý ngoài phạm vi quy trình SOP',
          );
        }
        const explicitProject = await loadProject(ctx.trx, ctx.orgId, input.targetProjectId, false);
        assertNotArchived(explicitProject);
        assertCanManage(ctx, explicitProject, userId!);
        previewTargetProject = explicitProject;
      } else {
        const visibility: ProjectVisibility = input.projectVisibility ?? 'org';
        if (isSystem && visibility === 'private') {
          throw new DomainError('FORBIDDEN', 403, 'Tác vụ tự động không thể tạo dự án riêng tư không có chủ sở hữu');
        }
        if (!isSystem && userId !== null) {
          assertCanSetPrivateVisibility(ctx, userId, userId, visibility);
        }
      }
    }

    // Idempotent duplicate run_key check: return existing run without creating duplicate milestones or tasks.
    // When the recurring scheduler triggers `sched:<id>:<periodKey>`, also treat an existing month-end
    // retainer ops run (`retainer-ops:<periodKey>`) as already completed for that period so a `month_end`
    // or mid-month scheduled playbook never double-spawns next-month tasks.
    const scheduledPeriodKey = isSystem ? extractScheduledPeriodLabel(runKey) : null;
    const candidateRunKeys =
      scheduledPeriodKey !== null ? [runKey, `retainer-ops:${scheduledPeriodKey}`] : [runKey];
    const existingRun = await ctx.trx
      .selectFrom('ludy_projects.sop_playbook_run')
      .select([
        'id',
        'playbook_id',
        'run_key',
        'target_project_id',
        'milestone_id',
        'status',
        'started_at',
        'completed_at',
        'task_count',
        'done_task_count',
        'late_task_count',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('playbook_id', '=', playbook.id)
      .where('run_key', 'in', candidateRunKeys)
      .orderBy('started_at', 'desc')
      .limit(1)
      .executeTakeFirst();

    if (existingRun) {
      // If a scheduled worker tick hits an already-recorded run_key while next_run_on is still due,
      // advance next_run_on transactionally so sop_playbooks_due stops re-selecting the stale row.
      if (isSystem && playbook.next_run_on !== null && playbook.next_run_on <= todayVn) {
        await ctx.trx
          .updateTable('ludy_projects.sop_playbook')
          .set({
            next_run_on: nextScheduledRunOn,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', playbook.id)
          .execute();
      }
      const liveCountsMap = existingRun.milestone_id
        ? await loadLiveCountsByMilestone(ctx.trx, ctx.orgId, [existingRun.milestone_id])
        : new Map<string, LiveRunCounts>();
      const runView = toRunView(
        existingRun,
        existingRun.milestone_id ? liveCountsMap.get(existingRun.milestone_id) : undefined,
      );
      return {
        created: false,
        deduplicated: true,
        run: runView,
        targetProjectId: existingRun.target_project_id,
        spawnedProject: false,
        milestoneId: existingRun.milestone_id,
        taskIds: [],
        linkedSourceNote: false,
      };
    }

    const steps = parseStoredSteps(playbook.steps);
    if (steps.length === 0) {
      throw new DomainError('SOP_PLAYBOOK_NO_STEPS', 422, 'Quy trình SOP không có bước công việc nào');
    }

    // Compute VN working-day due dates for all steps and resolve milestone target_on.
    const stepDueDates = steps.map((step) => addVietnamWorkingDays(baseDateOn, step.relativeWorkingDays));
    let maxDueOn = stepDueDates[0] ?? baseDateOn;
    for (const d of stepDueDates) {
      if (d > maxDueOn) maxDueOn = d;
    }

    // Validate default assignee positions in one batch query; gracefully fall back to unassigned if stale/outside private project.
    const requestedSeats = steps
      .map((s) => s.defaultAssigneePositionId)
      .filter((id): id is string => id !== null);
    const spawnVisibility: ProjectVisibility = input.projectVisibility ?? 'org';
    const validPositionSet = await resolveExecutablePositionSet(
      ctx.trx,
      ctx.orgId,
      previewTargetProject ?? { id: null, visibility: spawnVisibility },
      userId,
      requestedSeats,
    );

    // Create kernel tasks BEFORE locking/inserting ludy_projects.project so position -> project lock order stays uniform.
    // Note (Refs #10092): user runs go through ctx.run('kernel.task.create'); system runs insert into ludy_kernel.task
    // directly because kernel.task.create currently enforces requireUser(ctx), and Slice 2 will add recurring scheduler wakeup.
    const createdTaskIds: string[] = [];
    const assignedTaskPairs: Array<{ taskId: string; positionId: string }> = [];
    for (let i = 0; i < steps.length; i += 1) {
      const step = steps[i]!;
      const dueOn = stepDueDates[i]!;
      const dueDate = todoDueInstant(dueOn, '23:59', DEFAULT_TIME_ZONE);
      if (Number.isNaN(dueDate.getTime())) {
        throw new DomainError('VALIDATION', 422, 'Ngày đến hạn tính từ quy trình SOP không hợp lệ');
      }
      const dueIso = dueDate.toISOString();
      const assigneePositionId =
        step.defaultAssigneePositionId !== null && validPositionSet.has(step.defaultAssigneePositionId)
          ? step.defaultAssigneePositionId
          : null;
      const checklist: TaskChecklistStep[] = step.checklistItems.map((text) => ({ text, done: false }));

      const taskId = await createKernelTaskForPlaybookStep(ctx, isSystem, {
        playbookId: playbook.id,
        title: step.title,
        description: step.description,
        assigneePositionId,
        dueIso,
        checklist,
      });
      createdTaskIds.push(taskId);
      if (assigneePositionId !== null) {
        assignedTaskPairs.push({ taskId, positionId: assigneePositionId });
      }
    }

    // Lock existing target project (re-validating non-archived + manage permission) or spawn a new project now.
    let targetProject: Pick<ProjectRow, 'id' | 'visibility'>;
    let spawnedProject = false;
    if (previewTargetProject !== null) {
      const lockedProject = await loadProject(ctx.trx, ctx.orgId, previewTargetProject.id, true);
      assertNotArchived(lockedProject);
      if (!isSystem) {
        assertCanManage(ctx, lockedProject, userId!);
      }
      // Under the project lock, re-validate private-project membership so a concurrent projects.member.remove
      // cannot leave a newly created private-project task assigned to a removed non-member's seat.
      if (lockedProject.visibility === 'private' && assignedTaskPairs.length > 0) {
        const recheckedSeats = await resolveExecutablePositionSet(
          ctx.trx,
          ctx.orgId,
          lockedProject,
          userId,
          assignedTaskPairs.map((p) => p.positionId),
        );
        const staleTaskIds = assignedTaskPairs
          .filter((p) => !recheckedSeats.has(p.positionId))
          .map((p) => p.taskId);
        if (staleTaskIds.length > 0) {
          await ctx.trx
            .updateTable('ludy_kernel.task')
            .set({ assignee_position_id: null, updated_at: ctx.now })
            .where('org_id', '=', ctx.orgId)
            .where('id', 'in', staleTaskIds)
            .execute();
        }
      }
      targetProject = lockedProject;
    } else {
      const newProjectName = (input.projectName?.trim() || `${playbook.name} (${runKey})`).slice(0, PROJECT_NAME_MAX);
      const createdProject = await ctx.trx
        .insertInto('ludy_projects.project')
        .values({
          org_id: ctx.orgId,
          name: newProjectName,
          description: null,
          owner_user_id: userId,
          status: 'active',
          visibility: spawnVisibility,
          is_template: false,
          template_tasks: '[]',
          created_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning(['id', 'visibility'])
        .executeTakeFirstOrThrow();

      if (userId !== null) {
        await ctx.trx
          .insertInto('ludy_projects.project_member')
          .values({
            org_id: ctx.orgId,
            project_id: createdProject.id,
            user_id: userId,
            created_at: ctx.now,
          })
          .execute();
      }
      await ctx.emit('projects.project.created', { projectId: createdProject.id, ownerUserId: userId });
      targetProject = { id: createdProject.id, visibility: createdProject.visibility as ProjectVisibility };
      spawnedProject = true;
    }

    // Lock existing milestones on target project and enforce active milestone cap (50).
    const existingMilestones = await ctx.trx
      .selectFrom('ludy_projects.project_milestone')
      .select(['id', 'name', 'status', 'sort_key'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', targetProject.id)
      .orderBy('sort_key', 'asc')
      .orderBy('id', 'asc')
      .forUpdate()
      .execute();

    const activeMilestones = existingMilestones.filter((m) => m.status !== 'archived');
    if (activeMilestones.length >= PROJECT_MILESTONES_ACTIVE_MAX) {
      throw new DomainError('PROJECT_MILESTONES_MAX', 422, 'Mỗi dự án tối đa 50 cột mốc đang hoạt động');
    }

    const defaultPrefix =
      typeof scheduleConfig.defaultMilestonePrefix === 'string' &&
      scheduleConfig.defaultMilestonePrefix.trim().length > 0
        ? scheduleConfig.defaultMilestonePrefix.trim()
        : playbook.name;
    const periodSuffix = isSystem ? (extractScheduledPeriodLabel(runKey) ?? runKey) : runKey;
    const requestedMilestoneName = input.milestoneName?.trim() || `${defaultPrefix} (${periodSuffix})`;
    const activeNamesLower = new Set(activeMilestones.map((m) => m.name.toLowerCase()));
    const milestoneName = buildRunMilestoneName(requestedMilestoneName, activeNamesLower);
    const milestoneSortKey = await nextMilestoneSortKey(ctx, targetProject.id, existingMilestones);

    const createdMilestone = await ctx.trx
      .insertInto('ludy_projects.project_milestone')
      .values({
        org_id: ctx.orgId,
        project_id: targetProject.id,
        name: milestoneName,
        description: null,
        target_on: maxDueOn,
        status: 'open',
        sort_key: milestoneSortKey,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    const [columns, allocatedNumbers, maxSortKeyRow] = await Promise.all([
      loadProjectColumns(ctx.trx, ctx.orgId, targetProject.id, false),
      allocateProjectTaskNumbers(ctx.trx, ctx.orgId, targetProject.id, createdTaskIds.length, ctx.now),
      ctx.trx
        .selectFrom('ludy_projects.project_task')
        .select('sort_key')
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', targetProject.id)
        .where('sort_key', 'is not', null)
        .orderBy('sort_key', 'desc')
        .limit(1)
        .executeTakeFirst(),
    ]);
    const todoColumnId = columns.length > 0 ? resolveTaskColumnId(columns, null, 'todo') : null;
    const existingMaxKey = maxSortKeyRow?.sort_key ?? null;
    let taskKeys: string[];
    if (existingMaxKey === null || existingMaxKey.length >= 160) {
      taskKeys = spreadKeys(createdTaskIds.length);
    } else {
      taskKeys = [];
      let cursor: string | null = existingMaxKey;
      for (let i = 0; i < createdTaskIds.length; i += 1) {
        const nextKey = keyBetween(cursor, null);
        taskKeys.push(nextKey);
        cursor = nextKey;
      }
    }

    await ctx.trx
      .insertInto('ludy_projects.project_task')
      .values(
        createdTaskIds.map((taskId, i) => ({
          org_id: ctx.orgId,
          project_id: targetProject.id,
          task_id: taskId,
          milestone_id: createdMilestone.id,
          column_id: todoColumnId,
          task_number: allocatedNumbers[i] ?? null,
          sort_key: taskKeys[i] ?? null,
          start_on: baseDateOn,
          priority: 'none',
          added_by: userId,
          created_at: ctx.now,
        })),
      )
      .execute();

    let insertedRun: RawRunRow;
    try {
      insertedRun = await ctx.trx
        .insertInto('ludy_projects.sop_playbook_run')
        .values({
          org_id: ctx.orgId,
          playbook_id: playbook.id,
          run_key: runKey,
          target_project_id: targetProject.id,
          milestone_id: createdMilestone.id,
          status: 'running',
          started_at: ctx.now,
          completed_at: null,
          task_count: createdTaskIds.length,
          done_task_count: 0,
          late_task_count: 0,
        })
        .returning([
          'id',
          'playbook_id',
          'run_key',
          'target_project_id',
          'milestone_id',
          'status',
          'started_at',
          'completed_at',
          'task_count',
          'done_task_count',
          'late_task_count',
        ])
        .executeTakeFirstOrThrow();
    } catch (error) {
      if (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '23505') {
        throw new DomainError('CONFLICT', 409, 'Lần chạy với khóa này đã tồn tại cho quy trình SOP');
      }
      throw error;
    }

    await ctx.trx
      .updateTable('ludy_projects.sop_playbook')
      .set({
        last_run_at: ctx.now,
        updated_at: ctx.now,
        ...(isSystem && playbook.next_run_on !== null && playbook.next_run_on <= todayVn
          ? { next_run_on: nextScheduledRunOn }
          : {}),
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', playbook.id)
      .execute();

    // Best-effort link source_note_id to target project via notes.link.add under caller RLS.
    // Never log private or unverified source_note_id in org-visible audit metadata.
    let linkedSourceNote = false;
    let sourceNoteVisibility: 'org' | 'private' | 'unverified' | null =
      playbook.source_note_id !== null ? 'unverified' : null;
    if (!isSystem && playbook.source_note_id !== null && ctx.installed('notes')) {
      try {
        const answer = await ctx.query<Note>('notes.note.get', { noteId: playbook.source_note_id });
        if (answer.status === 'ok') {
          sourceNoteVisibility = answer.value.visibility === 'private' ? 'private' : 'org';
          if (answer.value.mine && answer.value.deletedAt === null) {
            const linked = await ctx.tryRun(
              'notes.link.add',
              {
                noteId: playbook.source_note_id,
                targetType: 'projects.project',
                targetId: targetProject.id,
              },
              {
                recover: (r) =>
                  r.code === 'NOTE_AUTHOR_ONLY' ||
                  r.code === 'NOTE_LINK_LIMIT' ||
                  r.code === 'NOTE_LINK_EXISTS',
              },
            );
            linkedSourceNote = linked.status === 'ok';
          }
        }
      } catch (error) {
        if (!(error instanceof DomainError && (error.status === 404 || error.code === 'MODULE_OFF'))) {
          throw error;
        }
      }
    }

    if (!options.skipAudit) {
      ctx.audit({
        playbookId: playbook.id,
        runId: insertedRun.id,
        runKey: auditValue(PLAYBOOK_RUN_TABLE, 'run_key', runKey),
        targetProjectId: targetProject.id,
        milestoneId: createdMilestone.id,
        spawnedProject,
        taskCount: createdTaskIds.length,
        linkedSourceNote,
        ...(sourceNoteVisibility === null
          ? {}
          : sourceNoteVisibility === 'org'
            ? { sourceNoteId: playbook.source_note_id }
            : { sourceNote: 'private' as const }),
      });
    }

    await ctx.emit('projects.sop_playbook.run_started', {
      playbookId: playbook.id,
      runId: insertedRun.id,
      targetProjectId: targetProject.id,
      milestoneId: createdMilestone.id,
      taskCount: createdTaskIds.length,
    });
    for (const taskId of createdTaskIds) {
      await ctx.emit('projects.task.created', {
        projectId: targetProject.id,
        taskId,
        via: 'projects.sop_playbook',
      });
    }
    await ctx.activity(
      'projects.sop_playbook',
      playbook.id,
      'projects.sop_playbook.run_started',
      'Khởi chạy quy trình SOP',
    );

    return {
      created: true,
      deduplicated: false,
      run: toRunView(insertedRun, { taskCount: createdTaskIds.length, doneTaskCount: 0, lateTaskCount: 0 }),
      targetProjectId: targetProject.id,
      spawnedProject,
      milestoneId: createdMilestone.id,
      taskIds: createdTaskIds,
      linkedSourceNote,
    };
}

export const sopPlaybookRunNow = defineCommand({
  name: 'projects.sop_playbook.run_now',
  input: zSopPlaybookRunNowInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  // Calls kernel.task.create and best-effort notes.link.add via ctx.run / ctx.tryRun, so omits `writes`.
  handler: async (ctx, input): Promise<SopPlaybookRunNowResult> => executeSopPlaybookRun(ctx, input),
});

export interface SopPlaybookAdvisorInputs {
  asOfDate: string;
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
  bottlenecks: SopPlaybookBottlenecksResult;
  steps: SopPlaybookStepView[];
  sourceNote: SopPlaybookAdvisorSourceNote | null;
}

interface BottleneckTaskRow {
  milestone_id: string;
  sort_key: string;
  task_id: string;
  title: string;
  status: string;
  due: Date | string | null;
  done_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
  has_open_blocker: boolean;
  now_ts: Date | string;
}

function roundOneDecimal(value: number): number {
  return Math.round(value * 10) / 10;
}

function normalizeStepTitleKey(title: string): string {
  return title.trim().normalize('NFC').toLowerCase();
}

function toEpochMs(value: Date | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

function classifyBottleneckSeverity(score: number): SopPlaybookBottleneckSeverity {
  if (score >= 55) return 'high';
  if (score >= 25) return 'medium';
  if (score > 0) return 'low';
  return 'healthy';
}

async function computePlaybookBottlenecks(
  ctx: QueryContext,
  playbook: RawPlaybookRow,
  requestedMaxRuns: number | undefined,
): Promise<{
  bottlenecks: SopPlaybookBottlenecksResult;
  steps: SopPlaybookStepView[];
  readableNote: Note | null;
}> {
  const maxRuns = Math.min(
    Math.max(1, requestedMaxRuns ?? SOP_PLAYBOOK_BOTTLENECKS_DEFAULT_RUNS),
    SOP_PLAYBOOK_BOTTLENECKS_MAX_RUNS,
  );
  const steps = parseStoredSteps(playbook.steps);
  const readableNote = await loadReadableSourceNoteOrNull(ctx, playbook.source_note_id);
  const maskedSourceNoteId = readableNote !== null ? playbook.source_note_id : null;
  const maskedSourceNoteRevision = readableNote !== null ? playbook.source_note_revision : null;

  const { rows: countRows } = await sql<{ total_runs: number }>`
    SELECT COUNT(*)::int AS total_runs
      FROM ludy_projects.sop_playbook_run
     WHERE org_id = ${ctx.orgId}::uuid
       AND playbook_id = ${playbook.id}::uuid`.execute(ctx.trx);
  const totalRunCount = Number(countRows[0]?.total_runs ?? 0);

  const boundedRuns = await ctx.trx
    .selectFrom('ludy_projects.sop_playbook_run')
    .select(['id', 'milestone_id', 'started_at'])
    .where('org_id', '=', ctx.orgId)
    .where('playbook_id', '=', playbook.id)
    .orderBy('started_at', 'desc')
    .orderBy('id', 'desc')
    .limit(maxRuns)
    .execute();

  const milestoneIds = [
    ...new Set(
      boundedRuns
        .map((r) => r.milestone_id)
        .filter((id): id is string => id !== null),
    ),
  ];

  const runStartedByMilestone = new Map<string, number>();
  for (const run of boundedRuns) {
    if (run.milestone_id === null) continue;
    const ms = toEpochMs(run.started_at);
    if (ms !== null) {
      runStartedByMilestone.set(run.milestone_id, ms);
    }
  }

  interface StepAccumulator {
    observedTaskCount: number;
    doneCount: number;
    lateCompletionCount: number;
    overdueOpenCount: number;
    blockedCount: number;
    cycleHoursSum: number;
    cycleHoursSamples: number;
  }

  const accumulators: StepAccumulator[] = steps.map(() => ({
    observedTaskCount: 0,
    doneCount: 0,
    lateCompletionCount: 0,
    overdueOpenCount: 0,
    blockedCount: 0,
    cycleHoursSum: 0,
    cycleHoursSamples: 0,
  }));

  const stepIndicesByTitle = new Map<string, number[]>();
  for (let i = 0; i < steps.length; i += 1) {
    const key = normalizeStepTitleKey(steps[i]!.title);
    const list = stepIndicesByTitle.get(key);
    if (list) {
      list.push(i);
    } else {
      stepIndicesByTitle.set(key, [i]);
    }
  }

  let totalTasks = 0;
  let doneTasks = 0;
  let lateCompletedTasks = 0;
  let overdueOpenTasks = 0;
  let blockedTasks = 0;

  if (milestoneIds.length > 0 && steps.length > 0) {
    const { rows: taskRows } = await sql<BottleneckTaskRow>`
      SELECT
        pt.milestone_id,
        pt.sort_key,
        t.id AS task_id,
        t.title,
        t.status,
        t.due,
        t.done_at,
        t.created_at,
        t.updated_at,
        (
          t.status NOT IN ('done', 'cancelled')
          AND EXISTS (
            SELECT 1
              FROM ludy_projects.task_dependency dep
              JOIN ludy_kernel.task bt
                ON bt.org_id = dep.org_id
               AND bt.id = dep.blocker_task_id
             WHERE dep.org_id = pt.org_id
               AND dep.project_id = pt.project_id
               AND dep.blocked_task_id = t.id
               AND bt.status NOT IN ('done', 'cancelled')
          )
        ) AS has_open_blocker,
        pg_catalog.now() AS now_ts
      FROM ludy_projects.project_task pt
      JOIN ludy_kernel.task t
        ON t.org_id = pt.org_id
       AND t.id = pt.task_id
      WHERE pt.org_id = ${ctx.orgId}::uuid
        AND pt.milestone_id = ANY(${milestoneIds}::uuid[])
      ORDER BY pt.milestone_id ASC, pt.sort_key ASC, t.created_at ASC, t.id ASC`.execute(ctx.trx);

    const tasksByMilestone = new Map<string, BottleneckTaskRow[]>();
    for (const row of taskRows) {
      const bucket = tasksByMilestone.get(row.milestone_id);
      if (bucket) {
        bucket.push(row);
      } else {
        tasksByMilestone.set(row.milestone_id, [row]);
      }
    }

    for (const [milestoneId, runTasks] of tasksByMilestone) {
      const runStartedMs = runStartedByMilestone.get(milestoneId) ?? null;
      const matchedSteps = new Set<number>();
      const matchedTasks = new Map<number, number>();

      // Pass 1: exact normalized title match.
      for (let tIdx = 0; tIdx < runTasks.length; tIdx += 1) {
        const key = normalizeStepTitleKey(runTasks[tIdx]!.title);
        const candidates = stepIndicesByTitle.get(key);
        if (!candidates) continue;
        const found = candidates.find((stepIdx) => !matchedSteps.has(stepIdx));
        if (found !== undefined) {
          matchedSteps.add(found);
          matchedTasks.set(tIdx, found);
        }
      }

      // Pass 2: positional fallback only when task count matches step count (handles renamed steps).
      if (runTasks.length === steps.length) {
        for (let tIdx = 0; tIdx < runTasks.length; tIdx += 1) {
          if (matchedTasks.has(tIdx)) continue;
          if (!matchedSteps.has(tIdx)) {
            matchedSteps.add(tIdx);
            matchedTasks.set(tIdx, tIdx);
          }
        }
      }

      for (let tIdx = 0; tIdx < runTasks.length; tIdx += 1) {
        const stepIdx = matchedTasks.get(tIdx);
        if (stepIdx === undefined) continue;

        const task = runTasks[tIdx]!;
        const nowMs = toEpochMs(task.now_ts) ?? Date.now();
        const dueMs = toEpochMs(task.due);
        const isDone = task.status === 'done';
        const isCancelled = task.status === 'cancelled';
        const completedMs = isDone ? (toEpochMs(task.done_at) ?? toEpochMs(task.updated_at)) : null;
        const createdMs = toEpochMs(task.created_at);
        const startMs = createdMs ?? runStartedMs;

        const isLateDone = isDone && dueMs !== null && completedMs !== null && completedMs > dueMs;
        const isOverdueOpen = !isDone && !isCancelled && dueMs !== null && dueMs < nowMs;
        const isBlocked =
          !isDone && !isCancelled && (task.status === 'waiting' || task.has_open_blocker === true);

        totalTasks += 1;
        if (isDone) doneTasks += 1;
        if (isLateDone) lateCompletedTasks += 1;
        if (isOverdueOpen) overdueOpenTasks += 1;
        if (isBlocked) blockedTasks += 1;

        const acc = accumulators[stepIdx]!;
        acc.observedTaskCount += 1;
        if (isDone) {
          acc.doneCount += 1;
          if (completedMs !== null && startMs !== null) {
            const elapsedHours = Math.max(0, (completedMs - startMs) / 3_600_000);
            acc.cycleHoursSum += elapsedHours;
            acc.cycleHoursSamples += 1;
          }
        }
        if (isLateDone) acc.lateCompletionCount += 1;
        if (isOverdueOpen) acc.overdueOpenCount += 1;
        if (isBlocked) acc.blockedCount += 1;
      }
    }
  }

  const stepBottlenecks: SopPlaybookStepBottleneck[] = steps.map((step, index) => {
    const acc = accumulators[index]!;
    const completionRatePct =
      acc.observedTaskCount > 0
        ? roundOneDecimal((acc.doneCount / acc.observedTaskCount) * 100)
        : 0;
    const avgCycleHours =
      acc.cycleHoursSamples > 0
        ? roundOneDecimal(acc.cycleHoursSum / acc.cycleHoursSamples)
        : null;
    const avgCycleDays =
      avgCycleHours !== null ? roundOneDecimal(avgCycleHours / 24) : null;

    let bottleneckScore = 0;
    if (acc.observedTaskCount > 0) {
      const lateRate = acc.lateCompletionCount / acc.observedTaskCount;
      const overdueRate = acc.overdueOpenCount / acc.observedTaskCount;
      const blockedRate = acc.blockedCount / acc.observedTaskCount;
      const incompleteRate = Math.max(0, acc.observedTaskCount - acc.doneCount) / acc.observedTaskCount;
      const expectedDays = Math.max(1, step.relativeWorkingDays);
      const cycleOverrunRatio =
        avgCycleDays !== null
          ? Math.min(2, Math.max(0, (avgCycleDays - expectedDays) / expectedDays))
          : 0;

      const issueCount = acc.lateCompletionCount + acc.overdueOpenCount + acc.blockedCount;
      const hasBottleneckSignal = issueCount > 0 || cycleOverrunRatio > 0;
      if (hasBottleneckSignal) {
        const rawScore =
          lateRate * 40 +
          overdueRate * 45 +
          blockedRate * 35 +
          incompleteRate * 15 +
          cycleOverrunRatio * 20;
        const volumeBonus =
          issueCount > 0
            ? Math.min(
                10,
                acc.lateCompletionCount * 2 + acc.overdueOpenCount * 3 + acc.blockedCount * 2,
              )
            : 0;
        bottleneckScore = Math.round(rawScore) + volumeBonus;
      }
    }

    return {
      stepIndex: index,
      stepTitle: step.title,
      relativeWorkingDays: step.relativeWorkingDays,
      observedTaskCount: acc.observedTaskCount,
      doneCount: acc.doneCount,
      lateCompletionCount: acc.lateCompletionCount,
      overdueOpenCount: acc.overdueOpenCount,
      blockedCount: acc.blockedCount,
      completionRatePct,
      avgCycleHours,
      avgCycleDays,
      bottleneckScore,
      severity: classifyBottleneckSeverity(bottleneckScore),
    };
  });

  const topBottlenecks = stepBottlenecks
    .filter((step) => step.bottleneckScore > 0)
    .sort((a, b) => {
      if (b.bottleneckScore !== a.bottleneckScore) return b.bottleneckScore - a.bottleneckScore;
      const bIssues = b.overdueOpenCount + b.lateCompletionCount + b.blockedCount;
      const aIssues = a.overdueOpenCount + a.lateCompletionCount + a.blockedCount;
      if (bIssues !== aIssues) return bIssues - aIssues;
      return a.stepIndex - b.stepIndex;
    })
    .slice(0, SOP_PLAYBOOK_TOP_BOTTLENECKS_MAX);

  const overallCompletionRatePct =
    totalTasks > 0 ? roundOneDecimal((doneTasks / totalTasks) * 100) : 0;

  return {
    bottlenecks: {
      playbookId: playbook.id,
      playbookName: playbook.name,
      sourceNoteId: maskedSourceNoteId,
      sourceNoteRevision: maskedSourceNoteRevision,
      analyzedRunCount: boundedRuns.length,
      totalRunCount,
      maxRuns,
      overallCompletionRatePct,
      totalTasks,
      doneTasks,
      lateCompletedTasks,
      overdueOpenTasks,
      blockedTasks,
      steps: stepBottlenecks,
      topBottlenecks,
    },
    steps,
    readableNote,
  };
}

export const sopPlaybookBottlenecks = defineQuery({
  name: 'projects.sop_playbook.bottlenecks',
  input: zSopPlaybookBottlenecksInput,
  access: READERS,
  handler: async (ctx, input): Promise<SopPlaybookBottlenecksResult> => {
    userOf(ctx.actor);
    const playbook = await loadPlaybookRow(ctx.trx, ctx.orgId, input.playbookId, false);
    const { bottlenecks } = await computePlaybookBottlenecks(ctx, playbook, input.maxRuns);
    return bottlenecks;
  },
});

export const sopPlaybookAdvisorInputs = defineQuery({
  name: 'projects.sop_playbook.advisor_inputs',
  input: zSopPlaybookBottlenecksInput,
  access: READERS,
  handler: async (ctx, input): Promise<SopPlaybookAdvisorInputs> => {
    userOf(ctx.actor);
    const playbook = await loadPlaybookRow(ctx.trx, ctx.orgId, input.playbookId, false);

    const { rows: metaRows } = await sql<{
      today_vn: string;
      ai_stopped: boolean;
      budget_spent: boolean;
      whole_org: boolean;
    }>`
      SELECT
        pg_catalog.to_char((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 'YYYY-MM-DD') AS today_vn,
        (
          ludy_kernel.global_kill_switch_on('ai')
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.kill_switch k
             WHERE k.org_id = ${ctx.orgId}::uuid
               AND k.released_at IS NULL
               AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'projects'))
          )
        ) AS ai_stopped,
        ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'projects', NULL::uuid) AS budget_spent,
        ('*' = ANY ((ludy_kernel.ctx_le_scope())::text[])) AS whole_org`.execute(ctx.trx);

    const meta = metaRows[0];
    const asOfDate = meta?.today_vn ?? (await queryVnToday(ctx.trx));
    const aiAllowed = ctx.role !== null && ctx.role !== 'viewer';
    const aiStopped = meta?.ai_stopped === true;
    const aiBudgetSpent = meta?.budget_spent === true;
    const wholeOrg = meta?.whole_org === true;

    const { bottlenecks, steps, readableNote } = await computePlaybookBottlenecks(
      ctx,
      playbook,
      input.maxRuns,
    );

    const isWriter = ctx.role !== null && WRITERS.includes(ctx.role);
    const sourceNote: SopPlaybookAdvisorSourceNote | null =
      readableNote !== null
        ? {
            noteId: readableNote.id,
            title: readableNote.title,
            revision: readableNote.revision,
            canEdit:
              isWriter &&
              readableNote.deletedAt === null &&
              (readableNote.mine ||
                (readableNote.visibility === 'org' &&
                  readableNote.editableByOrg === true &&
                  wholeOrg)),
            currentMarkdown: readableNote.body,
          }
        : null;

    return {
      asOfDate,
      aiAllowed,
      aiStopped,
      aiBudgetSpent,
      bottlenecks,
      steps,
      sourceNote,
    };
  },
});

export const projectSopPlaybookCommands = [
  sopPlaybookCreate,
  sopPlaybookUpdate,
  sopPlaybookArchive,
  sopPlaybookRunNow,
];

export const projectSopPlaybookQueries = [
  sopPlaybookPreviewFromNote,
  sopPlaybookList,
  sopPlaybookRuns,
  sopPlaybookBottlenecks,
  sopPlaybookAdvisorInputs,
];
