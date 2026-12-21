// SPDX-License-Identifier: AGPL-3.0-only
// Projects Triage Inbox (#4493, ADR-0058): collects internal and external signals into ludy_projects.project_triage_item
// with canonical lock ordering (triage item FOR UPDATE -> roadmap_item FOR UPDATE -> kernel.task.create_from_triage (position) -> project FOR SHARE),
// #2604 private-project isolation, cross-module read verification via ctxQueryFn, and Vy AI assist source assembly.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import { allocateProjectTaskNumber } from './github.ts';
import {
  CONVERSATION_FACEBOOK_DIRECT_MAX,
  CONVERSATION_INSTAGRAM_DIRECT_MAX,
  CONVERSATION_REPLY_MAX,
  DEFAULT_TIME_ZONE,
  PROJECT_INTAKE_CUSTOM_QUESTIONS_MAX,
  PROJECT_TRIAGE_BY_CONVERSATION_LIMIT,
  PROJECT_TRIAGE_DECLINE_REASON_MAX,
  PROJECT_TRIAGE_DESCRIPTION_MAX,
  PROJECT_TRIAGE_INTAKE_CATEGORIES,
  PROJECT_TRIAGE_LIST_DEFAULT_LIMIT,
  PROJECT_TRIAGE_OPEN_TASKS_LIMIT,
  PROJECT_TRIAGE_PRIORITIES,
  PROJECT_TRIAGE_SOURCE_MESSAGE_ISSUE,
  PROJECT_TRIAGE_SOURCE_PAIR_ISSUE,
  PROJECT_TRIAGE_TITLE_MAX,
  PROJECT_TRIAGE_VY_MILESTONES_LIMIT,
  PROJECT_TRIAGE_VY_TASKS_LIMIT,
  auditValue,
  conversationRules,
  tableWrite,
  todoDueInstant,
  validProjectTriageSourceMessage,
  validProjectTriageSourcePair,
  zId,
  zProjectIntakeCustomAnswer,
  zProjectTriageAcceptInput,
  zProjectTriageByConversationInput,
  zProjectTriageCreateInput,
  zProjectTriageDeclineInput,
  zProjectTriageListInput,
  zProjectTriageMarkClientNotifiedInput,
  zProjectTriageMergeInput,
  zProjectTriageReopenInput,
  zProjectTriageSnoozeInput,
  type ConversationDetail,
  type ConversationKind,
  type ProjectIntakeCustomAnswer,
  type ProjectStatus,
  type ProjectTriageAcceptResult,
  type ProjectTriageByConversationResult,
  type ProjectTriageCounts,
  type ProjectTriageCycleOption,
  type ProjectTriageIntakeCategory,
  type ProjectTriageItem,
  type ProjectTriageLinkedTask,
  type ProjectTriageLinkedTaskStatus,
  type ProjectTriageListResult,
  type ProjectTriageMarkClientNotifiedResult,
  type ProjectTriagePriority,
  type ProjectTriageProjectOption,
  type ProjectTriageSeatOption,
  type ProjectTriageSourceChannel,
  type ProjectTriageSourceType,
  type ProjectTriageStatus,
  type ProjectTriageTaskOption,
  type ProjectVisibility,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandContext,
  type QueryContext,
} from '@ludy/kernel-runtime';
import type { MemberRole } from '@ludy/db';
import { projectsManifest } from './manifest.ts';
import { loadColumnsForProjects, loadProjectColumns, resolveTaskColumnId } from './columns.ts';
import { loadCycle } from './cycles.ts';
import { validateProjectMilestone } from './milestones.ts';
import { loadProjectsAiMeta } from './roadmap.ts';
import {
  READERS,
  WRITERS,
  assertNotArchived,
  canWriteProject,
  loadProject,
  memberProfilesMap,
  userOf,
} from './shared.ts';
import { assertSeatsAllowed, checkProjectsVyAccess } from './tasks-from-note.ts';
import { ctxQueryFn, readTasksFromSourceData } from './tasks-from-source.ts';

const TABLES = projectsManifest.tables;
const TRIAGE_TABLE = TABLES.ludy_projects.project_triage_item;
const TRIAGE_TASKS_FOR_ASSIST_LIMIT = 40;
const ASSIST_TITLE_CHARS = 240;
const ASSIST_DESCRIPTION_CHARS = 1200;
const THREAD_EXTRACT_MESSAGES_LIMIT = 12;
const THREAD_EXTRACT_CHARS_MAX = 4000;
const THREAD_EXTRACT_PROJECTS_LIMIT = 25;
const THREAD_EXTRACT_ASSIGNEES_LIMIT = 40;
const RESOLUTION_DRAFT_COMMENTS_LIMIT = 10;
const RESOLUTION_DRAFT_NOTES_CHARS_MAX = 2000;
const RESOLUTION_DRAFT_MESSAGES_LIMIT = 4;
const RESOLUTION_DRAFT_MESSAGES_CHARS_MAX = 1200;

interface RawTriageRow {
  id: string;
  project_id: string;
  project_name: string;
  project_visibility: string;
  source_type: string;
  source_id: string | null;
  source_channel: string;
  source_message_id: string | null;
  sla_due_at: Date | string | null;
  client_notified_at: Date | string | null;
  client_notified_by: string | null;
  status: string;
  priority: string;
  title: string;
  description: string | null;
  custom_answers?: unknown;
  tainted: boolean;
  snoozed_until: Date | string | null;
  accepted_task_id: string | null;
  merged_into_task_id: string | null;
  decline_reason: string | null;
  triaged_by: string | null;
  triaged_at: Date | string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface ProjectTriageAssistSource {
  item: {
    id: string;
    projectId: string;
    projectName: string;
    sourceType: ProjectTriageSourceType;
    sourceId: string | null;
    status: ProjectTriageStatus;
    priority: ProjectTriagePriority;
    title: string;
    description: string | null;
    tainted: boolean;
  };
  candidates: {
    seats: Array<{ positionId: string; label: string }>;
    cycles: Array<{ cycleId: string; label: string; status: string }>;
    tasks: Array<{ taskId: string; title: string; status: string; tainted: boolean }>;
  };
  todayVn: string;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

export interface ProjectTriageVyInputsSource {
  item: {
    id: string;
    projectId: string;
    projectName: string;
    sourceType: ProjectTriageSourceType;
    sourceId: string | null;
    status: ProjectTriageStatus;
    priority: ProjectTriagePriority;
    title: string;
    description: string | null;
    tainted: boolean;
  };
  tasks: Array<{
    taskId: string;
    title: string;
    status: string;
    priority: ProjectTriagePriority;
    tainted: boolean;
  }>;
  milestones: Array<{
    milestoneId: string;
    name: string;
    targetOn: string | null;
    status: string;
  }>;
  priorities: readonly ProjectTriagePriority[];
  categories: readonly ProjectTriageIntakeCategory[];
  todayVn: string;
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

export interface ProjectTriageThreadExtractMessage {
  direction: 'in' | 'out';
  authorKind: 'contact' | 'member' | 'system';
  body: string;
  sentAt: string;
}

export interface ProjectTriageThreadExtractSource {
  conversationId: string;
  channelProvider: string;
  conversationKind: ConversationKind;
  sourceChannel: ProjectTriageSourceChannel;
  senderUnverified: boolean;
  subject: string | null;
  contactLabel: string | null;
  messages: ProjectTriageThreadExtractMessage[];
  projects: Array<{ projectId: string; name: string }>;
  assignees: Array<{ positionId: string; label: string }>;
  todayVn: string;
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

export interface ProjectTriageResolutionDraftSource {
  triageItemId: string;
  projectId: string;
  projectName: string;
  conversationId: string;
  conversationKind: ConversationKind;
  channelProvider: string;
  sourceChannel: ProjectTriageSourceChannel;
  replyAllowed: boolean;
  replyMaxLength: number;
  senderUnverified: boolean;
  conversationSubject: string | null;
  contactLabel: string | null;
  triageTitle: string;
  task: {
    id: string;
    title: string;
    description: string | null;
    status: string;
    tainted: boolean;
  };
  completionNotes: string[];
  recentMessages: ProjectTriageThreadExtractMessage[];
  todayVn: string;
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

function resolveConversationReplyMaxLength(provider: string, kind: ConversationKind): number {
  if (provider === 'facebook_page' && kind === 'direct') return CONVERSATION_FACEBOOK_DIRECT_MAX;
  if (provider === 'instagram' && kind === 'direct') return CONVERSATION_INSTAGRAM_DIRECT_MAX;
  return conversationRules(provider)?.replyMax ?? CONVERSATION_REPLY_MAX;
}

function collectBoundedMessages(
  messages: ConversationDetail['messages'],
  maxCount: number,
  maxTotalChars: number,
): ProjectTriageThreadExtractMessage[] {
  const nonEmpty = messages
    .filter((m) => !m.removed && m.body.trim().length > 0)
    .slice(-maxCount);
  const pickedReversed: ProjectTriageThreadExtractMessage[] = [];
  let remaining = maxTotalChars;
  for (let i = nonEmpty.length - 1; i >= 0 && remaining > 0; i -= 1) {
    const m = nonEmpty[i]!;
    const trimmed = m.body.trim();
    let body: string;
    if (trimmed.length <= remaining) {
      body = trimmed;
    } else if (remaining <= 3) {
      break;
    } else {
      body = `${trimmed.slice(0, remaining - 3).trimEnd()}...`;
    }
    pickedReversed.push({
      direction: m.direction,
      authorKind: m.authorKind,
      body,
      sentAt: m.sentAt,
    });
    remaining -= body.length;
  }
  return pickedReversed.reverse();
}

function collectBoundedNotes(bodies: readonly string[], maxTotalChars: number): string[] {
  const pickedReversed: string[] = [];
  let remaining = maxTotalChars;
  // Input bodies are ordered newest-first; keep newest completion notes prioritized.
  for (const raw of bodies) {
    if (remaining <= 0) break;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    let body: string;
    if (trimmed.length <= remaining) {
      body = trimmed;
    } else if (remaining <= 3) {
      break;
    } else {
      body = `${trimmed.slice(0, remaining - 3).trimEnd()}...`;
    }
    pickedReversed.push(body);
    remaining -= body.length;
  }
  return pickedReversed.reverse();
}

function isoOf(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return new Date(value).toISOString();
}

export function mapConversationProviderToTriageChannel(
  provider: string | null | undefined,
): ProjectTriageSourceChannel {
  switch (provider) {
    case 'zalo_oa':
      return 'zalo';
    case 'facebook_page':
      return 'messenger';
    case 'email':
      return 'email';
    case 'whatsapp':
      return 'whatsapp';
    default:
      return 'other';
  }
}

const LOCAL_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function resolveDueDateIso(dueDate: string | null | undefined): string | null {
  if (dueDate === null || dueDate === undefined) return null;
  const dt = LOCAL_DATE_RE.test(dueDate)
    ? todoDueInstant(dueDate, '23:59', DEFAULT_TIME_ZONE)
    : new Date(dueDate);
  if (Number.isNaN(dt.getTime())) {
    throw new DomainError('VALIDATION', 422, 'Ngày hết hạn không hợp lệ');
  }
  return dt.toISOString();
}

function normalizeOptionalText(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function shortText(value: string, max: number): string {
  return Array.from(value.replace(/\s+/g, ' ').trim()).slice(0, max).join('');
}

const zStoredTriageCustomAnswers = z
  .array(zProjectIntakeCustomAnswer)
  .max(PROJECT_INTAKE_CUSTOM_QUESTIONS_MAX);

function parseTriageCustomAnswers(raw: unknown): ProjectIntakeCustomAnswer[] | null {
  if (raw === null || raw === undefined) return null;
  const parsed = zStoredTriageCustomAnswers.safeParse(raw);
  return parsed.success && parsed.data.length > 0 ? parsed.data : null;
}

function triageNotFound(): DomainError {
  return new DomainError('TRIAGE_ITEM_NOT_FOUND', 404, 'Không tìm thấy mục phân loại này');
}

function triageAlreadyResolved(): DomainError {
  return new DomainError('TRIAGE_ALREADY_RESOLVED', 409, 'Mục phân loại này đã được xử lý trước đó');
}

async function lockTriageItem(trx: CommandContext['trx'], orgId: string, itemId: string) {
  // Lock ludy_projects.project_triage_item alone first so canonical `triage_item -> roadmap_item -> position -> project` lock order stays intact.
  const locked = await trx
    .selectFrom('ludy_projects.project_triage_item')
    .select([
      'id',
      'project_id',
      'source_type',
      'source_id',
      'source_channel',
      'source_message_id',
      'sla_due_at',
      'client_notified_at',
      'client_notified_by',
      'status',
      'priority',
      'title',
      'description',
      'tainted',
      'snoozed_until',
      'accepted_task_id',
      'merged_into_task_id',
      'decline_reason',
      'triaged_by',
      'triaged_at',
      'created_by',
      'created_at',
      'updated_at',
    ])
    .where('org_id', '=', orgId)
    .where('id', '=', itemId)
    .forUpdate()
    .executeTakeFirst();

  if (!locked) throw triageNotFound();

  const proj = await trx
    .selectFrom('ludy_projects.project')
    .select(['id'])
    .where('org_id', '=', orgId)
    .where('id', '=', locked.project_id)
    .where('is_template', '=', false)
    .executeTakeFirst();
  if (!proj) throw triageNotFound();

  return locked;
}

async function loadTriageItemView(trx: QueryContext['trx'], orgId: string, itemId: string, now: Date): Promise<ProjectTriageItem> {
  const rows = await hydrateTriageItems(
    trx,
    orgId,
    await trx
      .selectFrom('ludy_projects.project_triage_item as pti')
      .innerJoin('ludy_projects.project as p', (join) =>
        join.onRef('p.org_id', '=', 'pti.org_id').onRef('p.id', '=', 'pti.project_id'),
      )
      .select([
        'pti.id',
        'pti.project_id',
        'p.name as project_name',
        'p.visibility as project_visibility',
        'pti.source_type',
        'pti.source_id',
        'pti.source_channel',
        'pti.source_message_id',
        'pti.sla_due_at',
        'pti.client_notified_at',
        'pti.client_notified_by',
        'pti.status',
        'pti.priority',
        'pti.title',
        'pti.description',
        'pti.tainted',
        'pti.snoozed_until',
        'pti.accepted_task_id',
        'pti.merged_into_task_id',
        'pti.decline_reason',
        'pti.triaged_by',
        'pti.triaged_at',
        'pti.created_by',
        'pti.created_at',
        'pti.updated_at',
      ])
      .where('pti.org_id', '=', orgId)
      .where('pti.id', '=', itemId)
      .where('p.is_template', '=', false)
      .execute(),
    now,
    { includeCustomAnswers: false, includeLiveDetails: false },
  );
  const item = rows[0];
  if (!item) throw triageNotFound();
  return item;
}

interface HydrateTriageOptions {
  includeCustomAnswers?: boolean;
  // Write command responses are cached in ludy_kernel.idempotency_key.response; omit live conversation
  // contact labels and linked task titles/assignees on writes so PDPL erasure or revoked thread access
  // can never be replayed from idempotency_key.response (list and by_conversation hydrate live under RLS).
  includeLiveDetails?: boolean;
}

async function hydrateTriageItems(
  trx: QueryContext['trx'],
  orgId: string,
  rows: readonly RawTriageRow[],
  now: Date,
  options: HydrateTriageOptions = {},
): Promise<ProjectTriageItem[]> {
  if (rows.length === 0) return [];
  const includeCustomAnswers = options.includeCustomAnswers ?? true;
  const includeLiveDetails = options.includeLiveDetails ?? true;

  const linkedTaskIds = includeLiveDetails
    ? [
        ...new Set(
          rows
            .map((r) => r.accepted_task_id ?? r.merged_into_task_id)
            .filter((id): id is string => id !== null),
        ),
      ]
    : [];
  const linkedTaskRows =
    linkedTaskIds.length > 0
      ? await trx
          .selectFrom('ludy_kernel.task as t')
          .leftJoin('ludy_kernel.position as pos', (join) =>
            join.onRef('pos.org_id', '=', 't.org_id').onRef('pos.id', '=', 't.assignee_position_id'),
          )
          .select([
            't.id',
            't.title',
            't.status',
            't.due',
            't.done_at',
            'pos.holder_user_id',
            'pos.title as position_title',
          ])
          .where('t.org_id', '=', orgId)
          .where('t.id', 'in', linkedTaskIds)
          .execute()
      : [];

  const userIds = [
    ...rows.flatMap((r) => [r.created_by, r.triaged_by]),
    ...linkedTaskRows.map((t) => t.holder_user_id),
  ].filter((id): id is string => id !== null);
  const profiles = await memberProfilesMap(trx, userIds);

  const linkedTasksById = new Map<string, ProjectTriageLinkedTask>();
  for (const t of linkedTaskRows) {
    const holderProfile = t.holder_user_id ? profiles.get(t.holder_user_id) : undefined;
    const assigneeName =
      holderProfile?.displayName ?? holderProfile?.email ?? normalizeOptionalText(t.position_title) ?? null;
    linkedTasksById.set(t.id, {
      id: t.id,
      title: t.title,
      status: t.status as ProjectTriageLinkedTaskStatus,
      due: isoOf(t.due),
      doneAt: isoOf(t.done_at),
      assigneeName,
    });
  }

  const conversationIds = includeLiveDetails
    ? [
        ...new Set(
          rows
            .filter((r) => r.source_type === 'kernel.conversation' && r.source_id !== null)
            .map((r) => r.source_id as string),
        ),
      ]
    : [];
  const visibleConversationIds = new Set<string>();
  const sourceContactLabels = new Map<string, string | null>();
  if (conversationIds.length > 0) {
    // Hydrated live under caller RLS (never persisted on project_triage_item); PDPL erasure clears label immediately.
    const contactRows = await trx
      .selectFrom('ludy_kernel.conversation as c')
      .leftJoin('ludy_kernel.conversation_identity as i', (join) =>
        join.onRef('i.org_id', '=', 'c.org_id').onRef('i.id', '=', 'c.identity_id'),
      )
      .leftJoin('ludy_kernel.party as p', (join) =>
        join
          .onRef('p.org_id', '=', 'c.org_id')
          .on(sql<boolean>`p.id = COALESCE(c.party_id, i.party_id)`),
      )
      .select([
        'c.id as conversation_id',
        'i.display_name as identity_display_name',
        'i.erased_at as identity_erased_at',
        'p.name as party_name',
        'p.erased_at as party_erased_at',
      ])
      .where('c.org_id', '=', orgId)
      .where('c.id', 'in', conversationIds)
      .execute();
    for (const c of contactRows) {
      visibleConversationIds.add(c.conversation_id);
      if (c.identity_erased_at !== null || c.party_erased_at !== null) {
        sourceContactLabels.set(c.conversation_id, null);
      } else {
        sourceContactLabels.set(
          c.conversation_id,
          normalizeOptionalText(c.identity_display_name) ?? normalizeOptionalText(c.party_name) ?? null,
        );
      }
    }
  }

  const roadmapIds = [
    ...new Set(
      rows
        .filter((r) => r.source_type === 'roadmap.item' && r.source_id !== null)
        .map((r) => r.source_id as string),
    ),
  ];
  const roadmapTitles = new Map<string, string>();
  if (roadmapIds.length > 0) {
    const roadmapRows = await trx
      .selectFrom('ludy_projects.roadmap_item')
      .select(['id', 'public_title'])
      .where('org_id', '=', orgId)
      .where('id', 'in', roadmapIds)
      .execute();
    for (const r of roadmapRows) {
      roadmapTitles.set(r.id, r.public_title);
    }
  }

  const intakeFormIds = [
    ...new Set(
      rows
        .filter((r) => r.source_type === 'projects.intake_form' && r.source_id !== null)
        .map((r) => r.source_id as string),
    ),
  ];
  const intakeFormTitles = new Map<string, string>();
  if (intakeFormIds.length > 0) {
    const formRows = await trx
      .selectFrom('ludy_projects.project_intake_form')
      .select(['id', 'title'])
      .where('org_id', '=', orgId)
      .where('id', 'in', intakeFormIds)
      .execute();
    for (const f of formRows) {
      intakeFormTitles.set(f.id, f.title);
    }
  }

  const nowMs = now.getTime();
  return rows.map((r) => {
    const snoozedUntilIso = isoOf(r.snoozed_until);
    const snoozeElapsed =
      r.status === 'snoozed' &&
      snoozedUntilIso !== null &&
      new Date(snoozedUntilIso).getTime() <= nowMs;

    const sourceLabel =
      r.source_type === 'roadmap.item' && r.source_id
        ? (roadmapTitles.get(r.source_id) ?? null)
        : r.source_type === 'projects.intake_form' && r.source_id
          ? (intakeFormTitles.get(r.source_id) ?? null)
          : null;

    const sourceContactLabel =
      r.source_type === 'kernel.conversation' && r.source_id
        ? (sourceContactLabels.get(r.source_id) ?? null)
        : null;

    const linkedTaskId = r.accepted_task_id ?? r.merged_into_task_id;
    const linkedTask = linkedTaskId ? (linkedTasksById.get(linkedTaskId) ?? null) : null;
    const readyToNotifyClient =
      r.source_type === 'kernel.conversation' &&
      r.source_id !== null &&
      visibleConversationIds.has(r.source_id) &&
      r.client_notified_at === null &&
      linkedTask !== null &&
      linkedTask.status === 'done';

    const triagedProfile = r.triaged_by ? profiles.get(r.triaged_by) : undefined;
    const createdProfile = r.created_by ? profiles.get(r.created_by) : undefined;

    return {
      id: r.id,
      projectId: r.project_id,
      projectName: r.project_name,
      projectVisibility: r.project_visibility as ProjectVisibility,
      sourceType: r.source_type as ProjectTriageSourceType,
      sourceId: r.source_id,
      sourceChannel: r.source_channel as ProjectTriageSourceChannel,
      sourceMessageId: r.source_message_id,
      sourceContactLabel,
      sourceLabel,
      slaDueAt: isoOf(r.sla_due_at),
      clientNotifiedAt: isoOf(r.client_notified_at),
      clientNotifiedBy: r.client_notified_by,
      linkedTask,
      readyToNotifyClient,
      status: r.status as ProjectTriageStatus,
      priority: r.priority as ProjectTriagePriority,
      title: r.title,
      description: r.description,
      ...(includeCustomAnswers ? { customAnswers: parseTriageCustomAnswers(r.custom_answers) } : {}),
      tainted: r.tainted,
      snoozedUntil: snoozedUntilIso,
      snoozeElapsed,
      acceptedTaskId: r.accepted_task_id,
      mergedIntoTaskId: r.merged_into_task_id,
      declineReason: r.decline_reason,
      triagedBy: r.triaged_by,
      triagedByName: triagedProfile?.displayName ?? triagedProfile?.email ?? null,
      triagedAt: isoOf(r.triaged_at),
      createdBy: r.created_by,
      createdByName: createdProfile?.displayName ?? createdProfile?.email ?? null,
      createdAt: new Date(r.created_at).toISOString(),
      updatedAt: new Date(r.updated_at).toISOString(),
    };
  });
}

async function resolveProjectSeatsForProjects(
  trx: QueryContext['trx'],
  orgId: string,
  projectIds: readonly string[],
): Promise<ProjectTriageSeatOption[]> {
  if (projectIds.length === 0) return [];
  const members = await trx
    .selectFrom('ludy_projects.project_member')
    .select(['project_id', 'user_id'])
    .where('org_id', '=', orgId)
    .where('project_id', 'in', [...projectIds])
    .execute();

  const userProjectIds = new Map<string, string[]>();
  for (const m of members) {
    const arr = userProjectIds.get(m.user_id) ?? [];
    if (!arr.includes(m.project_id)) arr.push(m.project_id);
    userProjectIds.set(m.user_id, arr);
  }
  const memberUserIds = [...userProjectIds.keys()];
  if (memberUserIds.length === 0) return [];

  const positions = await trx
    .selectFrom('ludy_kernel.position')
    .select(['id', 'title', 'holder_user_id'])
    .where('org_id', '=', orgId)
    .where('status', '=', 'active')
    .where('holder_user_id', 'in', memberUserIds)
    .orderBy('title', 'asc')
    .orderBy('id', 'asc')
    .execute();

  const profiles = await memberProfilesMap(trx, memberUserIds);
  return positions.map((pos) => {
    const uid = pos.holder_user_id!;
    const prof = profiles.get(uid);
    return {
      id: pos.id,
      title: pos.title,
      status: 'active',
      onProject: true,
      holder: {
        type: 'user',
        userId: uid,
        displayName: prof?.displayName ?? null,
        email: prof?.email ?? null,
      },
      projectIds: userProjectIds.get(uid) ?? [],
    };
  });
}

export const projectTriageCreate = defineCommand({
  name: 'projects.triage.create',
  input: zProjectTriageCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  // Intentionally omits `writes`: when `acceptImmediately === true`, calls `ctx.run('kernel.task.create_from_triage', ...)`
  // and inserts into `ludy_projects.project_task` atomically in the same transaction (matching `projects.triage.accept`).
  target: (input) => ({ type: 'projects.project', id: input.projectId }),
  handler: async (ctx, input): Promise<{ item: ProjectTriageItem }> => {
    const userId = userOf(ctx.actor);
    if (!validProjectTriageSourcePair(input)) {
      throw new DomainError('VALIDATION', 422, PROJECT_TRIAGE_SOURCE_PAIR_ISSUE.message);
    }
    if (!validProjectTriageSourceMessage(input)) {
      throw new DomainError('VALIDATION', 422, PROJECT_TRIAGE_SOURCE_MESSAGE_ISSUE.message);
    }

    const previewProject = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertNotArchived(previewProject);

    let sourceId: string | null = null;
    let sourceChannel: ProjectTriageSourceChannel = 'other';
    let sourceMessageId: string | null = null;
    let tainted = false;

    if (input.sourceType === 'manual') {
      sourceId = null;
      sourceChannel = 'manual';
      tainted = input.tainted ?? false;
    } else if (input.sourceType === 'roadmap.item') {
      sourceId = input.sourceId!;
      sourceChannel = 'other';
      const roadmapItem = await ctx.trx
        .selectFrom('ludy_projects.roadmap_item as i')
        .innerJoin('ludy_projects.roadmap_board as b', (join) =>
          join.onRef('b.org_id', '=', 'i.org_id').onRef('b.id', '=', 'i.board_id'),
        )
        .select(['i.id', 'i.source', 'i.tainted'])
        .where('i.org_id', '=', ctx.orgId)
        .where('i.id', '=', sourceId)
        .executeTakeFirst();
      if (!roadmapItem) {
        throw new DomainError('ROADMAP_ITEM_NOT_FOUND', 404, 'Không tìm thấy mục lộ trình này');
      }
      tainted = Boolean(roadmapItem.tainted) || roadmapItem.source === 'public_submission';
    } else if (input.sourceType === 'projects.intake_form') {
      sourceId = input.sourceId!;
      sourceChannel = 'portal';
      const intakeForm = await ctx.trx
        .selectFrom('ludy_projects.project_intake_form')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', previewProject.id)
        .where('id', '=', sourceId)
        .executeTakeFirst();
      if (!intakeForm) {
        throw new DomainError('PROJECT_INTAKE_FORM_NOT_FOUND', 404, 'Không tìm thấy biểu mẫu tiếp nhận yêu cầu này');
      }
      tainted = true;
    } else if (input.sourceType === 'kernel.conversation') {
      sourceId = input.sourceId!;
      const convRes = await ctxQueryFn(ctx)<ConversationDetail>('kernel.conversation.get', {
        conversationId: sourceId,
      });
      if (convRes.status !== 'ok') {
        throw new DomainError('CONVERSATION_NOT_FOUND', 404, 'Không tìm thấy hội thoại này');
      }
      const detail = convRes.value;
      sourceChannel = mapConversationProviderToTriageChannel(detail.conversation.channel.provider);
      if (input.sourceMessageId !== undefined && input.sourceMessageId !== null) {
        // Query conversation_message directly under caller RLS so older messages beyond
        // kernel.conversation.get's newest-500 window still validate cleanly.
        const msgRow = await ctx.trx
          .selectFrom('ludy_kernel.conversation_message')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('conversation_id', '=', sourceId)
          .where('id', '=', input.sourceMessageId)
          .executeTakeFirst();
        if (!msgRow) {
          throw new DomainError('INVALID_SOURCE_MESSAGE', 400, 'Tin nhắn nguồn không thuộc hội thoại này');
        }
        sourceMessageId = input.sourceMessageId;
      }
      tainted = true;
    } else {
      sourceId = input.sourceId!;
      sourceChannel = 'other';
      await readTasksFromSourceData(ctxQueryFn(ctx), {
        sourceType: input.sourceType,
        sourceId,
        includeContent: false,
      });
      tainted = true;
    }

    const title = input.title.trim().slice(0, PROJECT_TRIAGE_TITLE_MAX).trim();
    const description = normalizeOptionalText(input.description);
    if (description !== null && description.length > PROJECT_TRIAGE_DESCRIPTION_MAX) {
      throw new DomainError('VALIDATION', 422, 'Mô tả vượt quá độ dài cho phép');
    }
    const priority: ProjectTriagePriority = input.priority ?? 'none';
    const slaDueAt = input.slaDueAt ? new Date(input.slaDueAt).toISOString() : null;

    if (input.acceptImmediately !== true) {
      const project = await loadProject(ctx.trx, ctx.orgId, previewProject.id, 'share');
      assertNotArchived(project);

      const inserted = await ctx.trx
        .insertInto('ludy_projects.project_triage_item')
        .values({
          org_id: ctx.orgId,
          project_id: project.id,
          source_type: input.sourceType,
          source_id: sourceId,
          source_channel: sourceChannel,
          source_message_id: sourceMessageId,
          sla_due_at: slaDueAt,
          client_notified_at: null,
          client_notified_by: null,
          status: 'pending',
          priority,
          title,
          description,
          tainted,
          snoozed_until: null,
          accepted_task_id: null,
          merged_into_task_id: null,
          decline_reason: null,
          triaged_by: null,
          triaged_at: null,
          created_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning('id')
        .executeTakeFirstOrThrow();

      const item = await loadTriageItemView(ctx.trx, ctx.orgId, inserted.id, ctx.now);

      ctx.audit({
        triageItemId: item.id,
        projectId: project.id,
        sourceType: input.sourceType,
        sourceId,
        sourceChannel,
        sourceMessageId,
        slaDueAt,
        priority,
        tainted,
        title: auditValue(TRIAGE_TABLE, 'title', title),
      });
      await ctx.emit('projects.triage.created', {
        projectId: project.id,
        triageItemId: item.id,
        sourceType: input.sourceType,
        sourceId,
        sourceChannel,
        tainted,
      });
      await ctx.activity('projects.project', project.id, 'projects.triage.created', 'Thêm mục mới vào hộp phân loại dự án');

      return { item };
    }

    // Atomic acceptImmediately path: preserve canonical lock order
    // (roadmap_item FOR UPDATE -> kernel.task.create_from_triage (position) -> project FOR SHARE).
    const preAllocatedItemId = randomUUID();
    const dueIso = resolveDueDateIso(input.dueDate);
    const positionId = input.assigneePositionId ?? null;

    const sourceRefType =
      input.sourceType === 'manual' || input.sourceType === 'projects.intake_form'
        ? 'projects.project_triage_item'
        : input.sourceType === 'roadmap.item'
          ? 'projects.roadmap_item'
          : (input.sourceType as 'kernel.conversation' | 'meetings.meeting');
    const sourceRefId =
      input.sourceType === 'manual' || input.sourceType === 'projects.intake_form'
        ? preAllocatedItemId
        : sourceId!;

    if (input.sourceType === 'roadmap.item' && sourceId !== null) {
      await ctx.trx
        .selectFrom('ludy_projects.roadmap_item')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', sourceId)
        .forUpdate()
        .executeTakeFirst();
    }

    const meetingSignal =
      input.sourceType === 'roadmap.item' && sourceId !== null
        ? await ctx.trx
            .selectFrom('ludy_projects.roadmap_signal')
            .select('id')
            .where('org_id', '=', ctx.orgId)
            .where('roadmap_item_id', '=', sourceId)
            .where('source_type', '=', 'meetings.meeting')
            .limit(1)
            .executeTakeFirst()
        : undefined;

    const created = await ctx.run<{ taskId: string }>('kernel.task.create_from_triage', {
      sourceType: sourceRefType,
      sourceId: sourceRefId,
      title,
      description,
      positionId,
      due: dueIso,
      tainted,
      ...(meetingSignal === undefined ? {} : { via: 'meetings.meeting' as const }),
    });

    const lockedProject = await loadProject(ctx.trx, ctx.orgId, previewProject.id, 'share');
    assertNotArchived(lockedProject);
    const freshColumns = await loadProjectColumns(ctx.trx, ctx.orgId, lockedProject.id, false);
    const chosenColumnId = resolveTaskColumnId(freshColumns, null, 'todo');
    if (positionId !== null) {
      await assertSeatsAllowed(ctx.trx, ctx.orgId, lockedProject.id, [positionId]);
    }

    const taskNumber = await allocateProjectTaskNumber(ctx.trx, ctx.orgId, lockedProject.id, ctx.now);

    await ctx.trx
      .insertInto('ludy_projects.project_task')
      .values({
        org_id: ctx.orgId,
        project_id: lockedProject.id,
        task_id: created.taskId,
        task_number: taskNumber,
        column_id: chosenColumnId,
        cycle_id: null,
        milestone_id: null,
        priority,
        added_by: userId,
        created_at: ctx.now,
      })
      .execute();

    const inserted = await ctx.trx
      .insertInto('ludy_projects.project_triage_item')
      .values({
        id: preAllocatedItemId,
        org_id: ctx.orgId,
        project_id: lockedProject.id,
        source_type: input.sourceType,
        source_id: sourceId,
        source_channel: sourceChannel,
        source_message_id: sourceMessageId,
        sla_due_at: slaDueAt,
        client_notified_at: null,
        client_notified_by: null,
        status: 'accepted',
        priority,
        title,
        description,
        tainted,
        snoozed_until: null,
        accepted_task_id: created.taskId,
        merged_into_task_id: null,
        decline_reason: null,
        triaged_by: userId,
        triaged_at: ctx.now,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    if (input.sourceType === 'roadmap.item' && sourceId && lockedProject.visibility === 'org') {
      await ctx.trx
        .updateTable('ludy_projects.roadmap_item')
        .set({
          linked_task_id: created.taskId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', sourceId)
        .where('linked_task_id', 'is', null)
        .where('moderation_status', 'not in', ['merged', 'archived'])
        .execute();
    }

    const item = await loadTriageItemView(ctx.trx, ctx.orgId, inserted.id, ctx.now);

    ctx.audit({
      triageItemId: item.id,
      projectId: lockedProject.id,
      taskId: created.taskId,
      acceptImmediately: true,
      sourceType: input.sourceType,
      sourceId,
      sourceChannel,
      sourceMessageId,
      slaDueAt,
      priority,
      tainted,
      title: auditValue(TRIAGE_TABLE, 'title', title),
    });
    // Omit projects.triage.created on acceptImmediately so triage.received automations (such as
    // vy_triage_suggest) do not fire on an item that bypassed the pending triage queue.
    await ctx.emit('projects.triage.accepted', {
      projectId: lockedProject.id,
      triageItemId: item.id,
      taskId: created.taskId,
      sourceType: input.sourceType,
      sourceId,
    });
    await ctx.emit('projects.task.created', {
      projectId: lockedProject.id,
      taskId: created.taskId,
      via: 'projects.triage',
    });
    await ctx.activity('projects.project', lockedProject.id, 'projects.triage.accepted', 'Tạo và chuyển ngay mục phân loại thành công việc dự án');

    return { item };
  },
});

export const projectTriageList = defineQuery({
  name: 'projects.triage.list',
  input: zProjectTriageListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectTriageListResult> => {
    userOf(ctx.actor);
    const role: MemberRole | null = ctx.role;

    if (input.projectId !== undefined) {
      await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    }

    const projectRows = await ctx.trx
      .selectFrom('ludy_projects.project')
      .select(['id', 'name', 'visibility', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('is_template', '=', false)
      .$if(input.projectId !== undefined, (qb) => qb.where('id', '=', input.projectId!))
      .$if(input.projectId === undefined, (qb) => qb.where('status', '<>', 'archived'))
      .orderBy('name', 'asc')
      .orderBy('id', 'asc')
      .execute();

    const projects: ProjectTriageProjectOption[] = projectRows.map((p) => ({
      id: p.id,
      name: p.name,
      visibility: p.visibility as ProjectVisibility,
      status: p.status as ProjectStatus,
      canWrite: canWriteProject(role, p.status as ProjectStatus),
    }));
    const projectIds = projects.map((p) => p.id);

    const limit = input.limit ?? PROJECT_TRIAGE_LIST_DEFAULT_LIMIT;

    let itemQuery = ctx.trx
      .selectFrom('ludy_projects.project_triage_item as pti')
      .innerJoin('ludy_projects.project as p', (join) =>
        join.onRef('p.org_id', '=', 'pti.org_id').onRef('p.id', '=', 'pti.project_id'),
      )
      .select([
        'pti.id',
        'pti.project_id',
        'p.name as project_name',
        'p.visibility as project_visibility',
        'pti.source_type',
        'pti.source_id',
        'pti.source_channel',
        'pti.source_message_id',
        'pti.sla_due_at',
        'pti.client_notified_at',
        'pti.client_notified_by',
        'pti.status',
        'pti.priority',
        'pti.title',
        'pti.description',
        'pti.custom_answers',
        'pti.tainted',
        'pti.snoozed_until',
        'pti.accepted_task_id',
        'pti.merged_into_task_id',
        'pti.decline_reason',
        'pti.triaged_by',
        'pti.triaged_at',
        'pti.created_by',
        'pti.created_at',
        'pti.updated_at',
      ])
      .where('pti.org_id', '=', ctx.orgId)
      .where('p.is_template', '=', false);

    if (input.projectId !== undefined) {
      itemQuery = itemQuery.where('pti.project_id', '=', input.projectId);
    } else {
      itemQuery = itemQuery.where('p.status', '<>', 'archived');
    }
    if (input.statuses !== undefined && input.statuses.length > 0) {
      itemQuery = itemQuery.where('pti.status', 'in', [...input.statuses]);
    }
    if (input.sourceChannels !== undefined && input.sourceChannels.length > 0) {
      itemQuery = itemQuery.where('pti.source_channel', 'in', [...input.sourceChannels]);
    }
    if (input.clientNotifyPending === true) {
      itemQuery = itemQuery
        .where('pti.source_type', '=', 'kernel.conversation')
        .where('pti.source_id', 'is not', null)
        .where('pti.client_notified_at', 'is', null)
        .where(sql<boolean>`(pti.accepted_task_id IS NOT NULL OR pti.merged_into_task_id IS NOT NULL)`)
        .where(
          sql<boolean>`EXISTS (
            SELECT 1
            FROM ludy_kernel.task t
            WHERE t.org_id = pti.org_id
              AND t.id = COALESCE(pti.accepted_task_id, pti.merged_into_task_id)
              AND t.status = 'done'
          )`,
        )
        .where(
          sql<boolean>`EXISTS (
            SELECT 1
            FROM ludy_kernel.conversation c
            WHERE c.org_id = pti.org_id
              AND c.id = pti.source_id
          )`,
        );
    }
    if (input.cursor !== undefined) {
      const cursorAt = input.cursor.createdAt;
      const cursorId = input.cursor.id;
      itemQuery = itemQuery.where(
        sql<boolean>`(pti.created_at, pti.id) < (${cursorAt}::timestamptz, ${cursorId}::uuid)`,
      );
    }

    const rawRows = await itemQuery
      .orderBy('pti.created_at', 'desc')
      .orderBy('pti.id', 'desc')
      .limit(limit + 1)
      .execute();

    const truncated = rawRows.length > limit;
    const pageRows = truncated ? rawRows.slice(0, limit) : rawRows;
    const now = new Date();
    const nowIso = now.toISOString();
    const items = await hydrateTriageItems(ctx.trx, ctx.orgId, pageRows, now);
    const lastItem = items.at(-1);
    const nextCursor = truncated && lastItem ? { createdAt: lastItem.createdAt, id: lastItem.id } : null;

    const projectFilterClause =
      input.projectId !== undefined
        ? sql<boolean>`pti.project_id = ${input.projectId}::uuid`
        : sql<boolean>`p.status <> 'archived'`;

    const { rows: countRows } = await sql<{
      pending: string;
      snoozed: string;
      accepted: string;
      merged: string;
      declined: string;
      snooze_elapsed: string;
    }>`
      SELECT
        pg_catalog.count(*) FILTER (WHERE pti.status = 'pending')::text AS pending,
        pg_catalog.count(*) FILTER (WHERE pti.status = 'snoozed')::text AS snoozed,
        pg_catalog.count(*) FILTER (WHERE pti.status = 'accepted')::text AS accepted,
        pg_catalog.count(*) FILTER (WHERE pti.status = 'merged')::text AS merged,
        pg_catalog.count(*) FILTER (WHERE pti.status = 'declined')::text AS declined,
        pg_catalog.count(*) FILTER (WHERE pti.status = 'snoozed' AND pti.snoozed_until <= ${nowIso}::timestamptz)::text AS snooze_elapsed
      FROM ludy_projects.project_triage_item pti
      JOIN ludy_projects.project p
        ON p.org_id = pti.org_id
       AND p.id = pti.project_id
     WHERE pti.org_id = ${ctx.orgId}::uuid
       AND p.is_template = false
       AND ${projectFilterClause}`.execute(ctx.trx);

    const c = countRows[0];
    const counts: ProjectTriageCounts = {
      pending: Number(c?.pending ?? 0),
      snoozed: Number(c?.snoozed ?? 0),
      accepted: Number(c?.accepted ?? 0),
      merged: Number(c?.merged ?? 0),
      declined: Number(c?.declined ?? 0),
      snoozeElapsed: Number(c?.snooze_elapsed ?? 0),
    };

    const seats = await resolveProjectSeatsForProjects(ctx.trx, ctx.orgId, projectIds);

    const columns = await loadColumnsForProjects(ctx.trx, ctx.orgId, projectIds);

    const cycleRows =
      projectIds.length === 0
        ? []
        : await ctx.trx
            .selectFrom('ludy_projects.project_cycle')
            .select(['id', 'project_id', 'number', 'name', 'status', 'starts_on', 'ends_on'])
            .where('org_id', '=', ctx.orgId)
            .where('project_id', 'in', projectIds)
            .where('status', 'in', ['active', 'upcoming'])
            .orderBy('number', 'asc')
            .execute();

    const cycles: ProjectTriageCycleOption[] = cycleRows.map((cy) => ({
      id: cy.id,
      projectId: cy.project_id,
      number: cy.number,
      name: cy.name,
      status: cy.status,
      startsOn: cy.starts_on,
      endsOn: cy.ends_on,
    }));

    const taskRows =
      projectIds.length === 0
        ? []
        : await ctx.trx
            .selectFrom('ludy_projects.project_task as pt')
            .innerJoin('ludy_kernel.task as t', (join) =>
              join.onRef('t.org_id', '=', 'pt.org_id').onRef('t.id', '=', 'pt.task_id'),
            )
            .select(['t.id', 'pt.project_id', 't.title', 't.status'])
            .where('pt.org_id', '=', ctx.orgId)
            .where('pt.project_id', 'in', projectIds)
            .where('t.status', 'not in', ['done', 'cancelled'])
            .orderBy('t.created_at', 'desc')
            .orderBy('t.id', 'desc')
            .limit(PROJECT_TRIAGE_OPEN_TASKS_LIMIT)
            .execute();

    const openTasks: ProjectTriageTaskOption[] = taskRows.map((t) => ({
      id: t.id,
      projectId: t.project_id,
      title: t.title,
      status: t.status,
    }));

    const aiStatus = await checkProjectsVyAccess(ctx, { requireNotes: false });

    return {
      items,
      nextCursor,
      counts,
      projects,
      seats,
      columns,
      cycles,
      openTasks,
      aiStatus,
    };
  },
});

export const projectTriageAccept = defineCommand({
  name: 'projects.triage.accept',
  input: zProjectTriageAcceptInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  // Intentionally omits `writes`: calls `ctx.run('kernel.task.create_from_triage', ...)` after locking the triage item.
  target: (input) => ({ type: 'projects.project_triage_item', id: input.itemId }),
  handler: async (ctx, input): Promise<ProjectTriageAcceptResult> => {
    const userId = userOf(ctx.actor);

    const item = await lockTriageItem(ctx.trx, ctx.orgId, input.itemId);
    if (item.status !== 'pending' && item.status !== 'snoozed') {
      throw triageAlreadyResolved();
    }

    const previewProject = await loadProject(ctx.trx, ctx.orgId, item.project_id, false);
    assertNotArchived(previewProject);

    const columns = await loadProjectColumns(ctx.trx, ctx.orgId, previewProject.id, false);
    const normalizedColumnId = input.columnId != null ? input.columnId.toLowerCase() : null;
    let chosenColumnId: string | null = null;
    let effectiveStatus: 'todo' | 'in_progress' | 'waiting' | 'in_review' | 'done' = 'todo';

    if (normalizedColumnId !== null) {
      const col = columns.find((c) => c.id.toLowerCase() === normalizedColumnId);
      if (!col) {
        throw new DomainError('COLUMN_NOT_FOUND', 404, 'Không tìm thấy cột trên bảng dự án');
      }
      chosenColumnId = col.id;
      effectiveStatus = col.taskStatus;
    } else {
      chosenColumnId = resolveTaskColumnId(columns, null, 'todo');
    }

    if (input.cycleId !== undefined && input.cycleId !== null) {
      const cycle = await loadCycle(ctx.trx, ctx.orgId, previewProject.id, input.cycleId, false);
      if (cycle.status === 'completed') {
        throw new DomainError('CYCLE_COMPLETED', 409, 'Chu kỳ đã hoàn thành, không thể thêm việc mới');
      }
    }
    if (input.milestoneId !== undefined && input.milestoneId !== null) {
      await validateProjectMilestone(ctx.trx, ctx.orgId, previewProject.id, input.milestoneId, true);
    }

    const title = (input.title ?? item.title).trim().slice(0, PROJECT_TRIAGE_TITLE_MAX).trim();
    const description =
      input.description !== undefined ? normalizeOptionalText(input.description) : item.description;
    const positionId = input.assigneePositionId ?? null;
    const due = input.due ?? null;
    const priority: ProjectTriagePriority = input.priority ?? (item.priority as ProjectTriagePriority);

    const sourceRefType =
      item.source_type === 'manual' || item.source_type === 'projects.intake_form'
        ? 'projects.project_triage_item'
        : item.source_type === 'roadmap.item'
          ? 'projects.roadmap_item'
          : (item.source_type as 'kernel.conversation' | 'meetings.meeting');
    const sourceRefId = item.source_type === 'projects.intake_form' ? item.id : (item.source_id ?? item.id);

    // Canonical lock order (#4631): lock source roadmap_item FOR UPDATE (when applicable) BEFORE
    // kernel.task.create_from_triage locks ludy_kernel.position and BEFORE we lock ludy_projects.project FOR SHARE,
    // matching roadmapItemConvertToTask and roadmap_item_privacy_guard_tr (`roadmap_item -> project_task -> project`).
    if (item.source_type === 'roadmap.item' && item.source_id !== null) {
      await ctx.trx
        .selectFrom('ludy_projects.roadmap_item')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', item.source_id)
        .forUpdate()
        .executeTakeFirst();
    }

    // A roadmap item that a meeting signal supports hands that origin to the task (source_ref.via), as in projects.roadmap.item.convert_to_task (#6173).
    const meetingSignal =
      item.source_type === 'roadmap.item' && item.source_id !== null
        ? await ctx.trx
            .selectFrom('ludy_projects.roadmap_signal')
            .select('id')
            .where('org_id', '=', ctx.orgId)
            .where('roadmap_item_id', '=', item.source_id)
            .where('source_type', '=', 'meetings.meeting')
            .limit(1)
            .executeTakeFirst()
        : undefined;
    const created = await ctx.run<{ taskId: string }>('kernel.task.create_from_triage', {
      sourceType: sourceRefType,
      sourceId: sourceRefId,
      title,
      description,
      positionId,
      due,
      tainted: item.tainted,
      ...(meetingSignal === undefined ? {} : { via: 'meetings.meeting' as const }),
    });

    if (effectiveStatus !== 'todo') {
      await ctx.run('kernel.task.set_status', { id: created.taskId, status: effectiveStatus });
    }

    const lockedProject = await loadProject(ctx.trx, ctx.orgId, previewProject.id, 'share');
    assertNotArchived(lockedProject);
    const freshColumns = await loadProjectColumns(ctx.trx, ctx.orgId, lockedProject.id, false);
    if (normalizedColumnId !== null) {
      const freshCol = freshColumns.find((c) => c.id.toLowerCase() === normalizedColumnId);
      if (!freshCol) {
        throw new DomainError('COLUMN_NOT_FOUND', 404, 'Không tìm thấy cột trên bảng dự án');
      }
      chosenColumnId = freshCol.id;
      if (freshCol.taskStatus !== effectiveStatus) {
        await ctx.run('kernel.task.set_status', { id: created.taskId, status: freshCol.taskStatus });
      }
    } else {
      chosenColumnId = resolveTaskColumnId(freshColumns, null, 'todo');
    }
    if (positionId !== null) {
      await assertSeatsAllowed(ctx.trx, ctx.orgId, lockedProject.id, [positionId]);
    }
    if (input.cycleId !== undefined && input.cycleId !== null) {
      const cycle = await loadCycle(ctx.trx, ctx.orgId, lockedProject.id, input.cycleId, false);
      if (cycle.status === 'completed') {
        throw new DomainError('CYCLE_COMPLETED', 409, 'Chu kỳ đã hoàn thành, không thể thêm việc mới');
      }
    }
    if (input.milestoneId !== undefined && input.milestoneId !== null) {
      await validateProjectMilestone(ctx.trx, ctx.orgId, lockedProject.id, input.milestoneId, true);
    }

    const taskNumber = await allocateProjectTaskNumber(ctx.trx, ctx.orgId, lockedProject.id, ctx.now);

    await ctx.trx
      .insertInto('ludy_projects.project_task')
      .values({
        org_id: ctx.orgId,
        project_id: lockedProject.id,
        task_id: created.taskId,
        task_number: taskNumber,
        column_id: chosenColumnId,
        cycle_id: input.cycleId ?? null,
        milestone_id: input.milestoneId ?? null,
        priority,
        added_by: userId,
        created_at: ctx.now,
      })
      .execute();

    await ctx.trx
      .updateTable('ludy_projects.project_triage_item')
      .set({
        status: 'accepted',
        priority,
        snoozed_until: null,
        accepted_task_id: created.taskId,
        merged_into_task_id: null,
        decline_reason: null,
        triaged_by: userId,
        triaged_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', item.id)
      .execute();

    if (item.source_type === 'roadmap.item' && item.source_id && lockedProject.visibility === 'org') {
      await ctx.trx
        .updateTable('ludy_projects.roadmap_item')
        .set({
          linked_task_id: created.taskId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', item.source_id)
        .where('linked_task_id', 'is', null)
        .where('moderation_status', 'not in', ['merged', 'archived'])
        .execute();
    }

    const updatedItem = await loadTriageItemView(ctx.trx, ctx.orgId, item.id, ctx.now);

    ctx.audit({
      triageItemId: item.id,
      projectId: lockedProject.id,
      taskId: created.taskId,
      sourceType: item.source_type,
      sourceId: item.source_id,
      tainted: item.tainted,
      priority: auditValue(TRIAGE_TABLE, 'priority', priority),
      title: auditValue(TRIAGE_TABLE, 'title', title),
    });
    await ctx.emit('projects.triage.accepted', {
      projectId: lockedProject.id,
      triageItemId: item.id,
      taskId: created.taskId,
      sourceType: item.source_type,
      sourceId: item.source_id,
    });
    await ctx.emit('projects.task.created', {
      projectId: lockedProject.id,
      taskId: created.taskId,
      via: 'projects.triage',
    });
    await ctx.activity('projects.project', lockedProject.id, 'projects.triage.accepted', 'Duyệt mục phân loại thành công việc dự án');

    return {
      item: updatedItem,
      taskId: created.taskId,
      projectId: lockedProject.id,
    };
  },
});

export const projectTriageMerge = defineCommand({
  name: 'projects.triage.merge',
  input: zProjectTriageMergeInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_triage_item', [
      'status',
      'snoozed_until',
      'accepted_task_id',
      'merged_into_task_id',
      'decline_reason',
      'triaged_by',
      'triaged_at',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.project_triage_item', id: input.itemId }),
  handler: async (ctx, input): Promise<{ item: ProjectTriageItem }> => {
    const userId = userOf(ctx.actor);
    const item = await lockTriageItem(ctx.trx, ctx.orgId, input.itemId);
    if (item.status !== 'pending' && item.status !== 'snoozed') {
      throw triageAlreadyResolved();
    }

    const project = await loadProject(ctx.trx, ctx.orgId, item.project_id, 'share');
    assertNotArchived(project);

    const targetTask = await ctx.trx
      .selectFrom('ludy_projects.project_task as pt')
      .innerJoin('ludy_kernel.task as t', (join) =>
        join.onRef('t.org_id', '=', 'pt.org_id').onRef('t.id', '=', 'pt.task_id'),
      )
      .select('pt.task_id')
      .where('pt.org_id', '=', ctx.orgId)
      .where('pt.project_id', '=', project.id)
      .where('pt.task_id', '=', input.targetTaskId)
      .executeTakeFirst();
    if (!targetTask) {
      throw new DomainError('TASK_NOT_FOUND', 404, 'Không tìm thấy công việc đích trong dự án này');
    }

    await ctx.trx
      .updateTable('ludy_projects.project_triage_item')
      .set({
        status: 'merged',
        snoozed_until: null,
        accepted_task_id: null,
        merged_into_task_id: targetTask.task_id,
        decline_reason: null,
        triaged_by: userId,
        triaged_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', item.id)
      .execute();

    const updatedItem = await loadTriageItemView(ctx.trx, ctx.orgId, item.id, ctx.now);

    ctx.audit({
      triageItemId: item.id,
      projectId: project.id,
      mergedIntoTaskId: targetTask.task_id,
      status: auditValue(TRIAGE_TABLE, 'status', 'merged'),
    });
    await ctx.emit('projects.triage.merged', {
      projectId: project.id,
      triageItemId: item.id,
      targetTaskId: targetTask.task_id,
    });
    await ctx.activity('projects.project', project.id, 'projects.triage.merged', 'Gộp mục phân loại vào công việc hiện có');

    return { item: updatedItem };
  },
});

export const projectTriageSnooze = defineCommand({
  name: 'projects.triage.snooze',
  input: zProjectTriageSnoozeInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_triage_item', [
      'status',
      'snoozed_until',
      'triaged_by',
      'triaged_at',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.project_triage_item', id: input.itemId }),
  handler: async (ctx, input): Promise<{ item: ProjectTriageItem }> => {
    const userId = userOf(ctx.actor);
    const snoozeMs = new Date(input.snoozedUntil).getTime();
    const nowMs = ctx.now.getTime();
    if (Number.isNaN(snoozeMs) || snoozeMs <= nowMs) {
      throw new DomainError('INVALID_SNOOZE_TIME', 422, 'Thời điểm tạm ẩn phải lớn hơn thời điểm hiện tại');
    }

    const item = await lockTriageItem(ctx.trx, ctx.orgId, input.itemId);
    if (item.status !== 'pending' && item.status !== 'snoozed') {
      throw triageAlreadyResolved();
    }

    const project = await loadProject(ctx.trx, ctx.orgId, item.project_id, 'share');
    assertNotArchived(project);

    await ctx.trx
      .updateTable('ludy_projects.project_triage_item')
      .set({
        status: 'snoozed',
        snoozed_until: input.snoozedUntil,
        triaged_by: userId,
        triaged_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', item.id)
      .execute();

    const updatedItem = await loadTriageItemView(ctx.trx, ctx.orgId, item.id, ctx.now);

    ctx.audit({
      triageItemId: item.id,
      projectId: project.id,
      status: auditValue(TRIAGE_TABLE, 'status', 'snoozed'),
      snoozedUntil: auditValue(TRIAGE_TABLE, 'snoozed_until', updatedItem.snoozedUntil),
    });
    await ctx.emit('projects.triage.snoozed', {
      projectId: project.id,
      triageItemId: item.id,
      snoozedUntil: updatedItem.snoozedUntil,
    });
    await ctx.activity('projects.project', project.id, 'projects.triage.snoozed', 'Tạm ẩn mục phân loại dự án');

    return { item: updatedItem };
  },
});

export const projectTriageDecline = defineCommand({
  name: 'projects.triage.decline',
  input: zProjectTriageDeclineInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_triage_item', [
      'status',
      'snoozed_until',
      'decline_reason',
      'triaged_by',
      'triaged_at',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.project_triage_item', id: input.itemId }),
  handler: async (ctx, input): Promise<{ item: ProjectTriageItem }> => {
    const userId = userOf(ctx.actor);
    const reason = normalizeOptionalText(input.declineReason);
    if (reason !== null && reason.length > PROJECT_TRIAGE_DECLINE_REASON_MAX) {
      throw new DomainError('VALIDATION', 422, 'Lý do từ chối vượt quá độ dài cho phép');
    }

    const item = await lockTriageItem(ctx.trx, ctx.orgId, input.itemId);
    if (item.status !== 'pending' && item.status !== 'snoozed') {
      throw triageAlreadyResolved();
    }

    const project = await loadProject(ctx.trx, ctx.orgId, item.project_id, 'share');
    assertNotArchived(project);

    await ctx.trx
      .updateTable('ludy_projects.project_triage_item')
      .set({
        status: 'declined',
        snoozed_until: null,
        decline_reason: reason,
        triaged_by: userId,
        triaged_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', item.id)
      .execute();

    const updatedItem = await loadTriageItemView(ctx.trx, ctx.orgId, item.id, ctx.now);

    ctx.audit({
      triageItemId: item.id,
      projectId: project.id,
      status: auditValue(TRIAGE_TABLE, 'status', 'declined'),
      declineReason: auditValue(TRIAGE_TABLE, 'decline_reason', reason),
    });
    await ctx.emit('projects.triage.declined', {
      projectId: project.id,
      triageItemId: item.id,
    });
    await ctx.activity('projects.project', project.id, 'projects.triage.declined', 'Từ chối mục phân loại dự án');

    return { item: updatedItem };
  },
});

export const projectTriageReopen = defineCommand({
  name: 'projects.triage.reopen',
  input: zProjectTriageReopenInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_triage_item', [
      'status',
      'snoozed_until',
      'decline_reason',
      'triaged_by',
      'triaged_at',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.project_triage_item', id: input.itemId }),
  handler: async (ctx, input): Promise<{ item: ProjectTriageItem }> => {
    userOf(ctx.actor);
    const item = await lockTriageItem(ctx.trx, ctx.orgId, input.itemId);
    if (item.status === 'accepted' || item.status === 'merged') {
      throw new DomainError('TRIAGE_TERMINAL_STATE', 409, 'Mục đã chuyển thành hoặc gộp vào công việc, không thể mở lại');
    }

    const project = await loadProject(ctx.trx, ctx.orgId, item.project_id, 'share');
    assertNotArchived(project);

    await ctx.trx
      .updateTable('ludy_projects.project_triage_item')
      .set({
        status: 'pending',
        snoozed_until: null,
        decline_reason: null,
        triaged_by: null,
        triaged_at: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', item.id)
      .execute();

    const updatedItem = await loadTriageItemView(ctx.trx, ctx.orgId, item.id, ctx.now);

    ctx.audit({
      triageItemId: item.id,
      projectId: project.id,
      status: auditValue(TRIAGE_TABLE, 'status', 'pending'),
    });
    await ctx.emit('projects.triage.reopened', {
      projectId: project.id,
      triageItemId: item.id,
    });
    await ctx.activity('projects.project', project.id, 'projects.triage.reopened', 'Mở lại mục phân loại dự án');

    return { item: updatedItem };
  },
});

export const projectTriageAssistSource = defineQuery({
  name: 'projects.triage_assist_source',
  input: z.strictObject({ itemId: zId }),
  access: WRITERS,
  handler: async (ctx, input): Promise<ProjectTriageAssistSource> => {
    userOf(ctx.actor);

    const row = await ctx.trx
      .selectFrom('ludy_projects.project_triage_item as pti')
      .innerJoin('ludy_projects.project as p', (join) =>
        join.onRef('p.org_id', '=', 'pti.org_id').onRef('p.id', '=', 'pti.project_id'),
      )
      .select([
        'pti.id',
        'pti.project_id',
        'p.name as project_name',
        'p.status as project_status',
        'pti.source_type',
        'pti.source_id',
        'pti.status',
        'pti.priority',
        'pti.title',
        'pti.description',
        'pti.tainted',
      ])
      .where('pti.org_id', '=', ctx.orgId)
      .where('pti.id', '=', input.itemId)
      .where('p.is_template', '=', false)
      .executeTakeFirst();

    if (!row) throw triageNotFound();
    if (row.project_status === 'archived') {
      throw new DomainError('PROJECT_ARCHIVED', 409, 'Dự án này đã được lưu trữ, không thể phân loại');
    }

    const meta = await loadProjectsAiMeta(ctx.trx, ctx.orgId);

    const seatOptions = await resolveProjectSeatsForProjects(ctx.trx, ctx.orgId, [row.project_id]);
    const seats = seatOptions.map((s) => {
      const holderName = s.holder?.type === 'user' ? s.holder.displayName : null;
      return {
        positionId: s.id,
        label: holderName ? `${s.title} (${holderName})` : s.title,
      };
    });

    const cycleRows = await ctx.trx
      .selectFrom('ludy_projects.project_cycle')
      .select(['id', 'number', 'name', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', row.project_id)
      .where('status', 'in', ['active', 'upcoming'])
      .orderBy('number', 'asc')
      .execute();
    const cycles = cycleRows.map((cy) => ({
      cycleId: cy.id,
      label: `#${cy.number} ${shortText(cy.name, 80)}`,
      status: cy.status,
    }));

    const openTasks = await ctx.trx
      .selectFrom('ludy_projects.project_task as pt')
      .innerJoin('ludy_kernel.task as t', (join) =>
        join.onRef('t.org_id', '=', 'pt.org_id').onRef('t.id', '=', 'pt.task_id'),
      )
      .select(['t.id', 't.title', 't.status', 't.tainted'])
      .where('pt.org_id', '=', ctx.orgId)
      .where('pt.project_id', '=', row.project_id)
      .where('t.status', 'not in', ['done', 'cancelled'])
      .orderBy('t.created_at', 'desc')
      .orderBy('t.id', 'desc')
      .limit(TRIAGE_TASKS_FOR_ASSIST_LIMIT)
      .execute();
    const tasks = openTasks.map((t) => ({
      taskId: t.id,
      title: shortText(t.title, ASSIST_TITLE_CHARS),
      status: t.status,
      tainted: t.tainted,
    }));

    return {
      item: {
        id: row.id,
        projectId: row.project_id,
        projectName: shortText(row.project_name, 120),
        sourceType: row.source_type as ProjectTriageSourceType,
        sourceId: row.source_id,
        status: row.status as ProjectTriageStatus,
        priority: row.priority as ProjectTriagePriority,
        title: shortText(row.title, ASSIST_TITLE_CHARS),
        description: row.description ? shortText(row.description, ASSIST_DESCRIPTION_CHARS) : null,
        tainted: row.tainted,
      },
      candidates: { seats, cycles, tasks },
      todayVn: meta.todayVn,
      aiStopped: meta.aiStopped,
      aiBudgetSpent: meta.aiBudgetSpent,
    };
  },
});

export const projectTriageVyInputs = defineQuery({
  name: 'projects.triage.vy_inputs',
  input: z.strictObject({ itemId: zId }),
  access: READERS,
  handler: async (ctx, input): Promise<ProjectTriageVyInputsSource> => {
    userOf(ctx.actor);

    const row = await ctx.trx
      .selectFrom('ludy_projects.project_triage_item as pti')
      .innerJoin('ludy_projects.project as p', (join) =>
        join.onRef('p.org_id', '=', 'pti.org_id').onRef('p.id', '=', 'pti.project_id'),
      )
      .select([
        'pti.id',
        'pti.project_id',
        'p.name as project_name',
        'p.status as project_status',
        'pti.source_type',
        'pti.source_id',
        'pti.status',
        'pti.priority',
        'pti.title',
        'pti.description',
        'pti.tainted',
      ])
      .where('pti.org_id', '=', ctx.orgId)
      .where('pti.id', '=', input.itemId)
      .where('p.is_template', '=', false)
      .executeTakeFirst();

    if (!row) throw triageNotFound();

    const [meta, taskRows, milestoneRows] = await Promise.all([
      loadProjectsAiMeta(ctx.trx, ctx.orgId),
      ctx.trx
        .selectFrom('ludy_projects.project_task as pt')
        .innerJoin('ludy_kernel.task as t', (join) =>
          join.onRef('t.org_id', '=', 'pt.org_id').onRef('t.id', '=', 'pt.task_id'),
        )
        .select(['t.id', 't.title', 't.status', 'pt.priority', 't.tainted'])
        .where('pt.org_id', '=', ctx.orgId)
        .where('pt.project_id', '=', row.project_id)
        .where('t.status', 'not in', ['done', 'cancelled'])
        .orderBy('t.updated_at', 'desc')
        .orderBy('t.id', 'desc')
        .limit(PROJECT_TRIAGE_VY_TASKS_LIMIT)
        .execute(),
      ctx.trx
        .selectFrom('ludy_projects.project_milestone')
        .select(['id', 'name', 'target_on', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', row.project_id)
        .where('status', '<>', 'archived')
        .orderBy('sort_key', 'asc')
        .orderBy('id', 'asc')
        .limit(PROJECT_TRIAGE_VY_MILESTONES_LIMIT)
        .execute(),
    ]);

    const prioritySet = new Set<string>(PROJECT_TRIAGE_PRIORITIES);
    const tasks = taskRows.map((t) => ({
      taskId: t.id,
      title: shortText(t.title, ASSIST_TITLE_CHARS),
      status: t.status,
      priority: (prioritySet.has(t.priority) ? t.priority : 'none') as ProjectTriagePriority,
      tainted: t.tainted,
    }));

    const milestones = milestoneRows.map((m) => ({
      milestoneId: m.id,
      name: shortText(m.name, 160),
      targetOn: m.target_on,
      status: m.status,
    }));

    return {
      item: {
        id: row.id,
        projectId: row.project_id,
        projectName: shortText(row.project_name, 120),
        sourceType: row.source_type as ProjectTriageSourceType,
        sourceId: row.source_id,
        status: row.status as ProjectTriageStatus,
        priority: (prioritySet.has(row.priority) ? row.priority : 'none') as ProjectTriagePriority,
        title: shortText(row.title, ASSIST_TITLE_CHARS),
        description: row.description ? shortText(row.description, ASSIST_DESCRIPTION_CHARS) : null,
        tainted: row.tainted,
      },
      tasks,
      milestones,
      priorities: [...PROJECT_TRIAGE_PRIORITIES],
      categories: [...PROJECT_TRIAGE_INTAKE_CATEGORIES],
      todayVn: meta.todayVn,
      aiAllowed: ctx.role !== 'viewer' && row.project_status !== 'archived',
      aiStopped: meta.aiStopped,
      aiBudgetSpent: meta.aiBudgetSpent,
    };
  },
});

export const projectTriageByConversation = defineQuery({
  name: 'projects.triage.by_conversation',
  input: zProjectTriageByConversationInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectTriageByConversationResult> => {
    userOf(ctx.actor);

    const convRes = await ctxQueryFn(ctx)<ConversationDetail>('kernel.conversation.get', {
      conversationId: input.conversationId,
    });
    if (convRes.status !== 'ok') {
      throw new DomainError('CONVERSATION_NOT_FOUND', 404, 'Không tìm thấy hội thoại này');
    }

    const rawRows = await ctx.trx
      .selectFrom('ludy_projects.project_triage_item as pti')
      .innerJoin('ludy_projects.project as p', (join) =>
        join.onRef('p.org_id', '=', 'pti.org_id').onRef('p.id', '=', 'pti.project_id'),
      )
      .select([
        'pti.id',
        'pti.project_id',
        'p.name as project_name',
        'p.visibility as project_visibility',
        'pti.source_type',
        'pti.source_id',
        'pti.source_channel',
        'pti.source_message_id',
        'pti.sla_due_at',
        'pti.client_notified_at',
        'pti.client_notified_by',
        'pti.status',
        'pti.priority',
        'pti.title',
        'pti.description',
        'pti.custom_answers',
        'pti.tainted',
        'pti.snoozed_until',
        'pti.accepted_task_id',
        'pti.merged_into_task_id',
        'pti.decline_reason',
        'pti.triaged_by',
        'pti.triaged_at',
        'pti.created_by',
        'pti.created_at',
        'pti.updated_at',
      ])
      .where('pti.org_id', '=', ctx.orgId)
      .where('pti.source_type', '=', 'kernel.conversation')
      .where('pti.source_id', '=', input.conversationId)
      .where('p.is_template', '=', false)
      .orderBy('pti.created_at', 'desc')
      .orderBy('pti.id', 'desc')
      .limit(PROJECT_TRIAGE_BY_CONVERSATION_LIMIT)
      .execute();

    const items = await hydrateTriageItems(ctx.trx, ctx.orgId, rawRows, new Date());
    return { items };
  },
});

export const projectTriageMarkClientNotified = defineCommand({
  name: 'projects.triage.mark_client_notified',
  input: zProjectTriageMarkClientNotifiedInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_triage_item', [
      'client_notified_at',
      'client_notified_by',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.project_triage_item', id: input.triageItemId }),
  handler: async (ctx, input): Promise<ProjectTriageMarkClientNotifiedResult> => {
    const userId = userOf(ctx.actor);
    const item = await lockTriageItem(ctx.trx, ctx.orgId, input.triageItemId);

    const project = await loadProject(ctx.trx, ctx.orgId, item.project_id, 'share');
    assertNotArchived(project);

    if (item.source_type !== 'kernel.conversation' || item.source_id === null) {
      throw new DomainError(
        'TRIAGE_NOT_CONVERSATION',
        409,
        'Mục phân loại này không gắn với hội thoại khách hàng',
      );
    }

    const convRes = await ctxQueryFn(ctx)<ConversationDetail>('kernel.conversation.get', {
      conversationId: item.source_id,
    });
    if (convRes.status !== 'ok') {
      throw new DomainError('CONVERSATION_NOT_FOUND', 404, 'Không tìm thấy hội thoại này');
    }

    const linkedTaskId = item.accepted_task_id ?? item.merged_into_task_id;
    const alreadyNotified = item.client_notified_at !== null;
    if (!alreadyNotified) {
      if (!linkedTaskId) {
        throw new DomainError(
          'TRIAGE_TASK_NOT_DONE',
          409,
          'Công việc liên kết chưa hoàn thành nên chưa thể đánh dấu đã báo khách',
        );
      }

      // Lock the linked task FOR SHARE so a concurrent task reopen cannot race with marking notified.
      const linkedTask = await ctx.trx
        .selectFrom('ludy_kernel.task')
        .select(['id', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', linkedTaskId)
        .forShare()
        .executeTakeFirst();
      if (!linkedTask || linkedTask.status !== 'done') {
        throw new DomainError(
          'TRIAGE_TASK_NOT_DONE',
          409,
          'Công việc liên kết chưa hoàn thành nên chưa thể đánh dấu đã báo khách',
        );
      }

      await ctx.trx
        .updateTable('ludy_projects.project_triage_item')
        .set({
          client_notified_at: ctx.now,
          client_notified_by: userId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', item.id)
        .execute();
    }

    const clientNotifiedAt = alreadyNotified
      ? new Date(item.client_notified_at!).toISOString()
      : ctx.now.toISOString();
    const clientNotifiedBy = alreadyNotified ? (item.client_notified_by ?? userId) : userId;

    ctx.audit({
      triageItemId: item.id,
      projectId: project.id,
      sourceId: item.source_id,
      linkedTaskId,
      alreadyNotified,
      clientNotifiedAt,
    });

    if (!alreadyNotified) {
      await ctx.emit('projects.triage.client_notified', {
        projectId: project.id,
        triageItemId: item.id,
        sourceId: item.source_id,
        linkedTaskId,
      });
      await ctx.activity(
        'projects.project',
        project.id,
        'projects.triage.client_notified',
        'Đánh dấu đã thông báo khách hàng sau khi hoàn thành công việc từ hộp phân loại',
      );
    }

    // Return strictly PII-free fields so idempotency_key.response never caches triage title,
    // description, contact names, or task titles across PDPL erasure or permission changes.
    return {
      triageItemId: item.id,
      projectId: project.id,
      clientNotifiedAt,
      clientNotifiedBy,
      alreadyNotified,
    };
  },
});

export const projectTriageCommands = [
  projectTriageCreate,
  projectTriageAccept,
  projectTriageMerge,
  projectTriageSnooze,
  projectTriageDecline,
  projectTriageReopen,
  projectTriageMarkClientNotified,
];

export const projectTriageThreadExtractSource = defineQuery({
  name: 'projects.triage.thread_extract_source',
  input: z.strictObject({ conversationId: zId }),
  access: WRITERS,
  handler: async (ctx, input): Promise<ProjectTriageThreadExtractSource> => {
    userOf(ctx.actor);

    const convRes = await ctxQueryFn(ctx)<ConversationDetail>('kernel.conversation.get', {
      conversationId: input.conversationId,
    });
    if (convRes.status !== 'ok') {
      throw new DomainError('CONVERSATION_NOT_FOUND', 404, 'Không tìm thấy hội thoại này');
    }

    const [projectRows, meta] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_projects.project')
        .select(['id', 'name', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('is_template', '=', false)
        .where('status', 'in', ['active', 'on_hold'])
        .orderBy('updated_at', 'desc')
        .orderBy('id', 'desc')
        .limit(THREAD_EXTRACT_PROJECTS_LIMIT)
        .execute(),
      loadProjectsAiMeta(ctx.trx, ctx.orgId),
    ]);

    const writableProjects = projectRows.filter((p) => canWriteProject(ctx.role, p.status as ProjectStatus));
    if (writableProjects.length === 0) {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Bạn không có dự án đang hoạt động nào mà bạn có quyền ghi',
      );
    }

    const seatOptions = await resolveProjectSeatsForProjects(
      ctx.trx,
      ctx.orgId,
      writableProjects.map((p) => p.id),
    );
    const seenPositions = new Set<string>();
    const assignees: Array<{ positionId: string; label: string }> = [];
    for (const s of seatOptions) {
      if (assignees.length >= THREAD_EXTRACT_ASSIGNEES_LIMIT) break;
      if (seenPositions.has(s.id)) continue;
      seenPositions.add(s.id);
      const holderName = s.holder?.type === 'user' ? s.holder.displayName : null;
      assignees.push({
        positionId: s.id,
        label: shortText(holderName ? `${s.title} (${holderName})` : s.title, 120),
      });
    }

    const conv = convRes.value.conversation;
    const rawContactLabel = conv.contact.partyName ?? conv.contact.displayName;
    const contactLabel = rawContactLabel ? shortText(rawContactLabel, 120) : null;
    const subject = conv.subject ? shortText(conv.subject, 200) : null;

    return {
      conversationId: conv.id,
      channelProvider: conv.channel.provider,
      conversationKind: conv.kind,
      sourceChannel: mapConversationProviderToTriageChannel(conv.channel.provider),
      senderUnverified: conv.senderUnverified === true,
      subject,
      contactLabel,
      messages: collectBoundedMessages(
        convRes.value.messages,
        THREAD_EXTRACT_MESSAGES_LIMIT,
        THREAD_EXTRACT_CHARS_MAX,
      ),
      projects: writableProjects.map((p) => ({
        projectId: p.id,
        name: shortText(p.name, 120),
      })),
      assignees,
      todayVn: meta.todayVn,
      aiAllowed: ctx.role !== 'viewer',
      aiStopped: meta.aiStopped,
      aiBudgetSpent: meta.aiBudgetSpent,
    };
  },
});

export const projectTriageResolutionDraftSource = defineQuery({
  name: 'projects.triage.resolution_draft_source',
  input: z.strictObject({ triageItemId: zId }),
  access: WRITERS,
  handler: async (ctx, input): Promise<ProjectTriageResolutionDraftSource> => {
    userOf(ctx.actor);

    const row = await ctx.trx
      .selectFrom('ludy_projects.project_triage_item as pti')
      .innerJoin('ludy_projects.project as p', (join) =>
        join.onRef('p.org_id', '=', 'pti.org_id').onRef('p.id', '=', 'pti.project_id'),
      )
      .select([
        'pti.id',
        'pti.project_id',
        'p.name as project_name',
        'p.status as project_status',
        'pti.source_type',
        'pti.source_id',
        'pti.source_channel',
        'pti.title',
        'pti.accepted_task_id',
        'pti.merged_into_task_id',
      ])
      .where('pti.org_id', '=', ctx.orgId)
      .where('pti.id', '=', input.triageItemId)
      .where('p.is_template', '=', false)
      .executeTakeFirst();

    if (!row) throw triageNotFound();
    if (row.project_status === 'archived') {
      throw new DomainError('PROJECT_ARCHIVED', 409, 'Dự án này đã được lưu trữ, không thể soạn phản hồi');
    }
    if (!canWriteProject(ctx.role, row.project_status as ProjectStatus)) {
      throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền soạn phản hồi cho dự án này');
    }
    if (row.source_type !== 'kernel.conversation' || !row.source_id) {
      throw new DomainError(
        'TRIAGE_NOT_CONVERSATION',
        409,
        'Mục phân loại này không gắn với hội thoại khách hàng',
      );
    }

    const linkedTaskId = row.accepted_task_id ?? row.merged_into_task_id;
    if (!linkedTaskId) {
      throw new DomainError(
        'TRIAGE_TASK_NOT_DONE',
        409,
        'Công việc liên kết chưa hoàn thành nên chưa thể soạn tin báo khách',
      );
    }

    const convRes = await ctxQueryFn(ctx)<ConversationDetail>('kernel.conversation.get', {
      conversationId: row.source_id,
    });
    if (convRes.status !== 'ok') {
      throw new DomainError('CONVERSATION_NOT_FOUND', 404, 'Không tìm thấy hội thoại gắn với mục phân loại này');
    }

    const [taskRow, commentRows, meta] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.task')
        .select(['id', 'title', 'description', 'status', 'tainted'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', linkedTaskId)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_kernel.task_comment')
        .select(['body'])
        .where('org_id', '=', ctx.orgId)
        .where('task_id', '=', linkedTaskId)
        .where('author_type', '=', 'user')
        .where('run_id', 'is', null)
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(RESOLUTION_DRAFT_COMMENTS_LIMIT)
        .execute(),
      loadProjectsAiMeta(ctx.trx, ctx.orgId),
    ]);

    if (!taskRow || taskRow.status !== 'done') {
      throw new DomainError(
        'TRIAGE_TASK_NOT_DONE',
        409,
        'Công việc liên kết chưa hoàn thành nên chưa thể soạn tin báo khách',
      );
    }

    const conv = convRes.value.conversation;
    const channelProvider = conv.channel.provider;
    const conversationKind = conv.kind;
    const rawContactLabel = conv.contact.partyName ?? conv.contact.displayName;

    return {
      triageItemId: row.id,
      projectId: row.project_id,
      projectName: shortText(row.project_name, 120),
      conversationId: conv.id,
      conversationKind,
      channelProvider,
      sourceChannel: mapConversationProviderToTriageChannel(channelProvider),
      replyAllowed: convRes.value.reply.allowed,
      replyMaxLength: resolveConversationReplyMaxLength(channelProvider, conversationKind),
      senderUnverified: conv.senderUnverified === true,
      conversationSubject: conv.subject ? shortText(conv.subject, 200) : null,
      contactLabel: rawContactLabel ? shortText(rawContactLabel, 120) : null,
      triageTitle: shortText(row.title, ASSIST_TITLE_CHARS),
      task: {
        id: taskRow.id,
        title: shortText(taskRow.title, ASSIST_TITLE_CHARS),
        description: taskRow.description ? shortText(taskRow.description, ASSIST_DESCRIPTION_CHARS) : null,
        status: taskRow.status,
        tainted: taskRow.tainted,
      },
      completionNotes: collectBoundedNotes(
        commentRows.map((c) => c.body),
        RESOLUTION_DRAFT_NOTES_CHARS_MAX,
      ),
      recentMessages: collectBoundedMessages(
        convRes.value.messages,
        RESOLUTION_DRAFT_MESSAGES_LIMIT,
        RESOLUTION_DRAFT_MESSAGES_CHARS_MAX,
      ),
      todayVn: meta.todayVn,
      aiAllowed: ctx.role !== 'viewer',
      aiStopped: meta.aiStopped,
      aiBudgetSpent: meta.aiBudgetSpent,
    };
  },
});

export const projectTriageQueries = [
  projectTriageList,
  projectTriageByConversation,
  projectTriageAssistSource,
  projectTriageVyInputs,
  projectTriageThreadExtractSource,
  projectTriageResolutionDraftSource,
];
