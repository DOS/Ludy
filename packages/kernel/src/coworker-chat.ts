// SPDX-License-Identifier: AGPL-3.0-only
// Runtime commands and queries for org coworker entitlements and per-member external coworker chat threads (#5682, Refs #5673).
// One write path: every entitlement and thread mutation runs through Runtime.execute(), with member-scoped RLS and
// ID/code-only audit payloads (never message text or client-supplied subjects).
import { sql, type UpdateObject } from 'kysely';
import { z } from 'zod';
import {
  COWORKER_ROSTER,
  NAMED_COWORKER_KEYS,
  columns,
  plainLine,
  tableWrite,
  zId,
  type CoworkerKey,
  type CoworkerReadinessItem,
  type CoworkerReadinessListResult,
  type CoworkerReadinessState,
} from '@ludy/kernel-contract';
import {
  COWORKER_ATTACHMENT_EXTRACTION_STATUSES,
  ORG_COWORKER_ENTITLEMENT_GRANT_MODES,
  ORG_COWORKER_KEYS,
  contextTaint,
  type CoworkerAttachmentExtractionStatus,
  type Database,
  type MemberRole,
  type OrgCoworkerKey,
} from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  DEPLOYMENT_DEFAULT_SETTER,
  commercialCeilingSql,
  extractCommercialAiBudget,
  resolveBillingSnapshotSafe,
  type BillingSnapshotPort,
  type CommercialAiBudget,
} from './ai-budget.ts';
import { COWORKER_PROVISION_STUCK, notifyMembers, ownersAndAdmins } from './notifications.ts';
import { offAppsOf } from './org-apps.ts';

const COWORKER_TABLES = {
  ludy_kernel: {
    org_coworker_entitlement: columns(['org_id', 'id', 'coworker_key', 'status', 'billing_entitled', 'billing_disabled', 'external_agent_id', 'external_grant_id', 'external_grant_mode', 'removal_pending', 'updated_at', 'updated_by']),
    member_coworker_thread: columns(['org_id', 'id', 'member_user_id', 'coworker_key', 'external_agent_id', 'external_session_id', 'archived_at', 'created_at', 'updated_at', 'pinned_at', 'task_id', 'proposal_id', 'cached_events_at', 'channel_id'], { title: 'pii', cached_events: 'pii' }),
    member_coworker_attachment: columns(
      [
        'org_id',
        'id',
        'thread_id',
        'member_user_id',
        'coworker_key',
        'storage_key',
        'generation',
        'sha256',
        'content_type',
        'size_bytes',
        'extraction_kind',
        'extraction_status',
        'attached_message_id',
        'expires_at',
        'deleted_at',
        'created_at',
      ],
      { filename: 'pii', extracted_text: 'pii', extracted_meta: 'pii' },
    ),
  },
} as const;

export const PAID_COWORKER_KEYS: ReadonlySet<OrgCoworkerKey> = new Set<OrgCoworkerKey>(['finance', 'sales', 'marketing']);

export interface CoworkerBillingEntitlementItem {
  readonly key: string;
  readonly active: boolean;
}

export type CoworkerBillingSnapshotResult =
  | { readonly kind: 'self_host' }
  | { readonly kind: 'fresh'; readonly snapshot: { readonly coworkers: readonly CoworkerBillingEntitlementItem[] } }
  | { readonly kind: 'stale'; readonly snapshot: { readonly coworkers: readonly CoworkerBillingEntitlementItem[] } }
  | { readonly kind: 'unavailable'; readonly reason?: string | undefined };

export type CoworkerBillingSnapshotPort = (orgId: string) => Promise<CoworkerBillingSnapshotResult>;

export async function resolveCoworkerBillingSnapshot(
  port: CoworkerBillingSnapshotPort | undefined,
  orgId: string,
): Promise<CoworkerBillingSnapshotResult> {
  if (!port) return { kind: 'self_host' };
  try {
    return await port(orgId);
  } catch {
    return { kind: 'unavailable', reason: 'port_error' };
  }
}

export function assertPaidCoworkerBillingEntitled(
  snapshot: CoworkerBillingSnapshotResult,
  coworkerKey: OrgCoworkerKey,
  options: { alreadyActiveAndEntitled: boolean },
): void {
  if (!PAID_COWORKER_KEYS.has(coworkerKey)) return;
  if (snapshot.kind === 'self_host') return;
  if (snapshot.kind === 'fresh') {
    const entry = snapshot.snapshot.coworkers.find((item) => item.key === coworkerKey);
    if (!entry || entry.active !== true) {
      throw new DomainError(
        'ENTITLEMENT_REQUIRED',
        403,
        'Tổ chức chưa đăng ký gói đồng nghiệp AI này',
        { coworkerKey },
      );
    }
    return;
  }
  // stale or unavailable: existing active coworkers continue unaffected, but new paid activations fail closed (503).
  if (options.alreadyActiveAndEntitled) return;
  throw new DomainError(
    'BILLING_UNAVAILABLE',
    503,
    'Dịch vụ kiểm tra gói cước tạm thời không phản hồi; không thể bật đồng nghiệp AI trả phí lúc này',
    { coworkerKey },
  );
}

export const COWORKER_ENTITLEMENT_STATUSES = ['active', 'disabled', 'suspended'] as const;
export type CoworkerEntitlementStatus = (typeof COWORKER_ENTITLEMENT_STATUSES)[number];
export const COWORKER_EXTERNAL_GRANT_MODES = ORG_COWORKER_ENTITLEMENT_GRANT_MODES;
export type CoworkerExternalGrantMode = (typeof COWORKER_EXTERNAL_GRANT_MODES)[number];

export const COWORKER_EXTERNAL_ID_MAX_LEN = 128;
export const COWORKER_THREAD_TITLE_MAX_LEN = 200;
export const COWORKER_THREAD_CACHED_EVENTS_MAX_COUNT = 200;
// Of those, at most this many are tool results (#13586), so a tool-heavy thread does not push its messages out of the window.
export const COWORKER_THREAD_CACHED_TOOL_RESULTS_MAX_COUNT = 60;
// Keep compact JSON strictly below Postgres CHECK octet_length(cached_events::text) <= 524288
// with comfortable margin for PostgreSQL jsonb::text whitespace formatting.
export const COWORKER_THREAD_CACHED_EVENTS_MAX_BYTES = 480_000;
export const COWORKER_ATTACHMENT_MAX_BYTES = 15 * 1024 * 1024;
export const COWORKER_ATTACHMENT_MAX_PER_TURN = 3;
export const COWORKER_ATTACHMENT_MAX_PENDING_PER_THREAD = 10;
export const COWORKER_ATTACHMENT_MAX_PER_MEMBER_24H = 50;
export const COWORKER_ATTACHMENT_MAX_EXTRACTED_BYTES = 16_384;
export const COWORKER_ATTACHMENT_RETENTION_DAYS = 30;
export const COWORKER_ATTACHMENT_LIST_LIMIT = 50;
export const COWORKER_ATTACHMENT_PREVIEW_MAX_CHARS = 240;
export const COWORKER_ATTACHMENT_WORKFLOW_TARGETS = ['finance_inbox', 'esign_draft', 'crm_dossier', 'hr_cv'] as const;
export type CoworkerAttachmentWorkflowTarget = (typeof COWORKER_ATTACHMENT_WORKFLOW_TARGETS)[number];
export const zCoworkerAttachmentWorkflowTarget = z.enum(COWORKER_ATTACHMENT_WORKFLOW_TARGETS);
export const zCoworkerAttachmentExtractionStatus = z.enum(COWORKER_ATTACHMENT_EXTRACTION_STATUSES);

const SHA256_RE = /^[0-9a-f]{64}$/;
const COWORKER_STORAGE_KEY_RE = /^coworker\/[0-9a-f-]{36}\/[0-9a-f]{64}$/;

export function suggestedWorkflowsForMime(contentType: string): CoworkerAttachmentWorkflowTarget[] {
  switch (contentType) {
    case 'application/pdf':
      return ['finance_inbox', 'esign_draft', 'crm_dossier', 'hr_cv'];
    case 'application/xml':
    case 'text/xml':
    case 'image/png':
    case 'image/jpeg':
    case 'image/webp':
      return ['finance_inbox'];
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
      return ['esign_draft', 'crm_dossier', 'hr_cv'];
    default:
      return [];
  }
}

export interface CoworkerAttachmentView {
  id: string;
  threadId: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  extractionStatus: CoworkerAttachmentExtractionStatus;
  extractionKind: string | null;
  extractedCharCount: number;
  truncated: boolean;
  preview: string;
  suggestedWorkflows: CoworkerAttachmentWorkflowTarget[];
  attachedMessageId: string | null;
  expiresAt: string;
  createdAt: string;
}

export interface CoworkerAttachmentForTurn {
  id: string;
  threadId: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  extractionStatus: CoworkerAttachmentExtractionStatus;
  extractionKind: string | null;
  extractedText: string | null;
  extractedMeta: Record<string, unknown>;
}

export interface CoworkerAttachmentForDispatch {
  id: string;
  threadId: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  storageKey: string;
  generation: string;
  extractionStatus: CoworkerAttachmentExtractionStatus;
  extractionKind: string | null;
}

const ALL_ROLES: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const ADMIN_ROLES: readonly MemberRole[] = ['owner', 'admin'];

function hasAsciiControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export const zCoworkerKey = z.enum(ORG_COWORKER_KEYS);
export const zCoworkerEntitlementStatus = z.enum(COWORKER_ENTITLEMENT_STATUSES);
export const zCoworkerExternalGrantMode = z.enum(COWORKER_EXTERNAL_GRANT_MODES);
export const zBoundedExternalId = z
  .string()
  .trim()
  .min(1)
  .max(COWORKER_EXTERNAL_ID_MAX_LEN)
  .refine((value) => !hasAsciiControlChars(value), 'external identifier must not contain control characters');

const zOptionalTitle = z.string().max(1000);

export interface CoworkerEntitlementView {
  id: string;
  coworkerKey: CoworkerKey;
  status: CoworkerEntitlementStatus;
  billingEntitled: boolean;
  externalAgentId: string | null;
  externalGrantId: string | null;
  externalGrantMode: CoworkerExternalGrantMode;
  updatedAt: string;
  updatedBy: string | null;
}

export interface CoworkerThreadView {
  id: string;
  coworkerKey: CoworkerKey;
  externalAgentId: string;
  externalSessionId: string;
  title: string | null;
  archivedAt: string | null;
  pinnedAt: string | null;
  taskId: string | null;
  proposalId: string | null;
  channelId: string | null;
  createdAt: string;
  updatedAt: string;
}

const THREAD_SELECT_COLUMNS = [
  'id',
  'coworker_key',
  'external_agent_id',
  'external_session_id',
  'title',
  'archived_at',
  'pinned_at',
  'task_id',
  'proposal_id',
  'channel_id',
  'created_at',
  'updated_at',
] as const;

function pgErrorCodeOf(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const direct = (error as { code?: unknown }).code;
  if (typeof direct === 'string') return direct;
  const cause = (error as { cause?: unknown }).cause;
  if (cause && typeof cause === 'object') {
    const nested = (cause as { code?: unknown }).code;
    if (typeof nested === 'string') return nested;
  }
  return null;
}

function mapThreadSubjectWriteError(error: unknown, hasSubjectLink: boolean): never {
  // Never mask context-seal / re-entry security faults (which also raise SQLSTATE 42501).
  if (contextTaint(error)) throw error;
  const code = pgErrorCodeOf(error);
  if (hasSubjectLink && (code === '42501' || code === '23503')) {
    throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy công việc hoặc đề xuất liên kết');
  }
  if (code === '23514') {
    throw new DomainError('INVALID', 422, 'Cuộc trò chuyện chỉ có thể gắn với một công việc hoặc một đề xuất');
  }
  throw error;
}

const zCachedEventUsage = z.strictObject({
  inputTokens: z.number().int().min(0).optional(),
  outputTokens: z.number().int().min(0).optional(),
});

export const zCoworkerCachedEvent = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('session.status_running'),
    sessionId: z.string().max(COWORKER_EXTERNAL_ID_MAX_LEN),
    runId: z.string().max(COWORKER_EXTERNAL_ID_MAX_LEN).optional(),
    eventId: z.string().max(COWORKER_EXTERNAL_ID_MAX_LEN).optional(),
  }),
  z.strictObject({
    type: z.literal('agent.message_delta'),
    sessionId: z.string().max(COWORKER_EXTERNAL_ID_MAX_LEN),
    delta: z.string().max(65_536),
    messageId: z.string().max(COWORKER_EXTERNAL_ID_MAX_LEN).optional(),
    runId: z.string().max(COWORKER_EXTERNAL_ID_MAX_LEN).optional(),
    eventId: z.string().max(COWORKER_EXTERNAL_ID_MAX_LEN).optional(),
  }),
  z.strictObject({
    type: z.literal('agent.message_snapshot'),
    sessionId: z.string().max(COWORKER_EXTERNAL_ID_MAX_LEN),
    text: z.string().max(131_072),
    messageId: z.string().max(COWORKER_EXTERNAL_ID_MAX_LEN).optional(),
    runId: z.string().max(COWORKER_EXTERNAL_ID_MAX_LEN).optional(),
    eventId: z.string().max(COWORKER_EXTERNAL_ID_MAX_LEN).optional(),
  }),
  z.strictObject({
    type: z.literal('agent.message'),
    sessionId: z.string().max(COWORKER_EXTERNAL_ID_MAX_LEN),
    messageId: z.string().min(1).max(COWORKER_EXTERNAL_ID_MAX_LEN),
    role: z.enum(['assistant', 'user', 'system']),
    text: z.string().max(131_072),
    createdAt: z.string().max(64).optional(),
    runId: z.string().max(COWORKER_EXTERNAL_ID_MAX_LEN).optional(),
    eventId: z.string().max(COWORKER_EXTERNAL_ID_MAX_LEN).optional(),
    usage: zCachedEventUsage.optional(),
  }),
  // Finished tool steps of a turn (#13586): labels only, never a tool's arguments or output.
  z.strictObject({
    type: z.literal('agent.tool_result'),
    sessionId: z.string().max(COWORKER_EXTERNAL_ID_MAX_LEN),
    toolCallId: z.string().min(1).max(COWORKER_EXTERNAL_ID_MAX_LEN),
    // Twice the relay's cut in characters: an astral character counts as two here.
    tool: z.string().max(160).optional(),
    status: z.enum(['ok', 'error']),
    durationMs: z.number().int().min(0).optional(),
    summary: z.string().max(400).optional(),
    missingConnector: z.enum(['google_calendar', 'gmail']).optional(),
    refs: z.array(z.strictObject({ type: z.enum(['task', 'proposal']), id: zId })).max(5).optional(),
    runId: z.string().max(COWORKER_EXTERNAL_ID_MAX_LEN).optional(),
    eventId: z.string().max(COWORKER_EXTERNAL_ID_MAX_LEN).optional(),
  }),
  z.strictObject({
    type: z.literal('session.status_idle'),
    sessionId: z.string().max(COWORKER_EXTERNAL_ID_MAX_LEN),
    runId: z.string().max(COWORKER_EXTERNAL_ID_MAX_LEN).optional(),
    eventId: z.string().max(COWORKER_EXTERNAL_ID_MAX_LEN).optional(),
    usage: zCachedEventUsage.optional(),
  }),
  z.strictObject({
    type: z.literal('session.error'),
    sessionId: z.string().max(COWORKER_EXTERNAL_ID_MAX_LEN),
    code: z.string().max(COWORKER_EXTERNAL_ID_MAX_LEN),
    message: z.string().max(500),
    retryable: z.boolean().optional(),
    runId: z.string().max(COWORKER_EXTERNAL_ID_MAX_LEN).optional(),
    eventId: z.string().max(COWORKER_EXTERNAL_ID_MAX_LEN).optional(),
  }),
]);
export type CoworkerCachedEvent = z.infer<typeof zCoworkerCachedEvent>;

function parseStoredCachedEvents(raw: unknown): CoworkerCachedEvent[] {
  if (!Array.isArray(raw)) return [];
  const out: CoworkerCachedEvent[] = [];
  for (const item of raw) {
    const parsed = zCoworkerCachedEvent.safeParse(item);
    if (parsed.success) {
      out.push(parsed.data);
    }
    if (out.length >= COWORKER_THREAD_CACHED_EVENTS_MAX_COUNT) break;
  }
  return out;
}

type CachedToolResult = Extract<CoworkerCachedEvent, { type: 'agent.tool_result' }>;

/** Same finished step: by event id, else by run and call id. A call id alone may be reused by a later turn. */
function isSameToolResult(a: CachedToolResult, b: CachedToolResult): boolean {
  if (a.eventId && b.eventId) return a.eventId === b.eventId;
  return Boolean(a.runId) && a.runId === b.runId && a.toolCallId === b.toolCallId;
}

/** Adds a turn to the cache; a message or tool step a background refresh already stored is replaced in place. */
export function mergeCachedEvents(
  existing: readonly CoworkerCachedEvent[],
  incoming: readonly CoworkerCachedEvent[],
): CoworkerCachedEvent[] {
  const merged = [...existing];
  const messageIndexById = new Map<string, number>();
  for (let i = 0; i < merged.length; i += 1) {
    const ev = merged[i];
    if (ev?.type === 'agent.message') {
      messageIndexById.set(ev.messageId, i);
    }
  }
  for (const ev of incoming) {
    if (ev.type === 'agent.message') {
      const existingIdx = messageIndexById.get(ev.messageId);
      if (existingIdx !== undefined) {
        merged[existingIdx] = ev;
      } else {
        messageIndexById.set(ev.messageId, merged.length);
        merged.push(ev);
      }
    } else if (ev.type === 'agent.tool_result') {
      const existingIdx = merged.findIndex((m) => m.type === 'agent.tool_result' && isSameToolResult(m, ev));
      if (existingIdx >= 0) merged[existingIdx] = ev;
      else merged.push(ev);
    } else {
      merged.push(ev);
    }
  }
  return merged;
}

/** Drops the oldest tool results past the cap, then the oldest events past the window. */
export function windowCachedEvents<T extends { type: string }>(events: readonly T[]): readonly T[] {
  let extraTools =
    events.filter((ev) => ev.type === 'agent.tool_result').length - COWORKER_THREAD_CACHED_TOOL_RESULTS_MAX_COUNT;
  const capped = extraTools > 0 ? events.filter((ev) => ev.type !== 'agent.tool_result' || extraTools-- <= 0) : events;
  return capped.length > COWORKER_THREAD_CACHED_EVENTS_MAX_COUNT
    ? capped.slice(-COWORKER_THREAD_CACHED_EVENTS_MAX_COUNT)
    : capped;
}

function trimCachedEventsToBudget(events: readonly CoworkerCachedEvent[]): {
  events: CoworkerCachedEvent[];
  serialized: string;
} {
  const windowed = windowCachedEvents(events);
  if (windowed.length === 0) {
    return { events: [], serialized: '[]' };
  }
  // Single-pass O(N) backward scan so large pages are never re-serialized repeatedly under FOR UPDATE.
  const keptPartsReversed: string[] = [];
  const keptEventsReversed: CoworkerCachedEvent[] = [];
  let totalBytes = 2; // '[]'
  for (let i = windowed.length - 1; i >= 0; i -= 1) {
    const ev = windowed[i]!;
    const part = JSON.stringify(ev);
    const partBytes = Buffer.byteLength(part, 'utf8') + (keptPartsReversed.length > 0 ? 1 : 0);
    if (totalBytes + partBytes > COWORKER_THREAD_CACHED_EVENTS_MAX_BYTES) {
      break;
    }
    totalBytes += partBytes;
    keptPartsReversed.push(part);
    keptEventsReversed.push(ev);
  }
  keptPartsReversed.reverse();
  keptEventsReversed.reverse();
  return {
    events: keptEventsReversed,
    serialized: `[${keptPartsReversed.join(',')}]`,
  };
}

export interface CoworkerChatPreflightResult {
  entitlement: CoworkerEntitlementView | null;
  thread: CoworkerThreadView | null;
  killSwitchTargets: readonly string[];
  cachedEvents?: readonly CoworkerCachedEvent[] | undefined;
  cachedEventsAt?: string | null | undefined;
}

function requireUser(ctx: Pick<CommandContext | QueryContext, 'actor'>): string {
  if (ctx.actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  }
  return ctx.actor.userId;
}

async function requireVyUse(ctx: Pick<CommandContext | QueryContext, 'trx'>): Promise<void> {
  const { rows } = await sql<{ ok: boolean }>`SELECT ludy_kernel.ctx_vy_use() AS ok`.execute(ctx.trx);
  if (rows[0]?.ok !== true) {
    throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
  }
}

export function sanitizeCoworkerThreadTitle(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const cleaned = plainLine(raw, COWORKER_THREAD_TITLE_MAX_LEN);
  return cleaned === '' ? null : cleaned;
}

function toEntitlementView(row: {
  id: string;
  coworker_key: string;
  status: string;
  billing_entitled: boolean;
  external_agent_id: string | null;
  external_grant_id: string | null;
  external_grant_mode: string;
  updated_at: Date;
  updated_by: string | null;
}): CoworkerEntitlementView {
  return {
    id: row.id,
    coworkerKey: row.coworker_key as CoworkerKey,
    status: row.status as CoworkerEntitlementStatus,
    billingEntitled: row.billing_entitled,
    externalAgentId: row.external_agent_id,
    externalGrantId: row.external_grant_id,
    externalGrantMode: row.external_grant_mode as CoworkerExternalGrantMode,
    updatedAt: row.updated_at.toISOString(),
    updatedBy: row.updated_by,
  };
}

function toThreadView(row: {
  id: string;
  coworker_key: string;
  external_agent_id: string;
  external_session_id: string;
  title: string | null;
  archived_at: Date | null;
  pinned_at: Date | null;
  task_id: string | null;
  proposal_id: string | null;
  channel_id: string | null;
  created_at: Date;
  updated_at: Date;
}): CoworkerThreadView {
  return {
    id: row.id,
    coworkerKey: row.coworker_key as CoworkerKey,
    externalAgentId: row.external_agent_id,
    externalSessionId: row.external_session_id,
    title: row.title,
    archivedAt: row.archived_at ? row.archived_at.toISOString() : null,
    pinnedAt: row.pinned_at ? row.pinned_at.toISOString() : null,
    taskId: row.task_id,
    proposalId: row.proposal_id,
    channelId: row.channel_id,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function asMetaRecord(raw: unknown): Record<string, unknown> {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

function toAttachmentView(row: {
  id: string;
  thread_id: string;
  filename: string;
  content_type: string;
  size_bytes: string;
  sha256: string;
  extraction_kind: string | null;
  extraction_status: CoworkerAttachmentExtractionStatus;
  extracted_text: string | null;
  extracted_meta: unknown;
  attached_message_id: string | null;
  expires_at: Date;
  created_at: Date;
}): CoworkerAttachmentView {
  const meta = asMetaRecord(row.extracted_meta);
  const text = row.extracted_text ?? '';
  const extractedCharCount =
    typeof meta.originalCharCount === 'number' && Number.isFinite(meta.originalCharCount)
      ? Math.max(0, Math.floor(meta.originalCharCount))
      : text.length;
  const truncated = meta.truncated === true;
  const preview = plainLine(text, COWORKER_ATTACHMENT_PREVIEW_MAX_CHARS);
  return {
    id: row.id,
    threadId: row.thread_id,
    filename: row.filename,
    contentType: row.content_type,
    sizeBytes: Number(row.size_bytes),
    sha256: row.sha256,
    extractionStatus: row.extraction_status,
    extractionKind: row.extraction_kind,
    extractedCharCount,
    truncated,
    preview,
    suggestedWorkflows: suggestedWorkflowsForMime(row.content_type),
    attachedMessageId: row.attached_message_id,
    expiresAt: row.expires_at.toISOString(),
    createdAt: row.created_at.toISOString(),
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function collectKillSwitchTargets(
  entitlement: { id: string; external_agent_id: string | null; external_grant_id: string | null } | undefined,
  thread?: { external_agent_id: string } | undefined,
): string[] {
  const targets = new Set<string>();
  if (entitlement) {
    targets.add(entitlement.id.toLowerCase());
    if (entitlement.external_agent_id && UUID_RE.test(entitlement.external_agent_id)) {
      targets.add(entitlement.external_agent_id.toLowerCase());
    }
    if (entitlement.external_grant_id && UUID_RE.test(entitlement.external_grant_id)) {
      targets.add(entitlement.external_grant_id.toLowerCase());
    }
  }
  if (thread?.external_agent_id && UUID_RE.test(thread.external_agent_id)) {
    targets.add(thread.external_agent_id.toLowerCase());
  }
  return [...targets];
}

async function isCoworkerKillSwitchEngaged(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  userId: string,
  agentTargets: readonly string[],
): Promise<boolean> {
  const normalized = agentTargets.map((target) => target.trim().toLowerCase()).filter((target) => target.length > 0 && target.length <= 128);
  const { rows } = await sql<{ stopped: boolean }>`
    SELECT ludy_kernel.global_kill_switch_on('ai') OR EXISTS (
      SELECT 1 FROM ludy_kernel.kill_switch k
      WHERE k.org_id = ${ctx.orgId}::uuid
        AND k.released_at IS NULL
        AND (
          k.scope = 'org'
          OR (k.scope = 'module' AND k.target = 'kernel')
          OR (k.scope = 'agent' AND k.target = ANY (${normalized}::text[]))
          OR (k.scope = 'agent' AND EXISTS (
            SELECT 1 FROM ludy_kernel.agent a
            WHERE a.org_id = ${ctx.orgId}::uuid
              AND a.kind = 'member_vy'
              AND a.member_user_id = ${userId}::uuid
              AND k.target = a.id::text
          ))
        )
    ) AS stopped`.execute(ctx.trx);
  return rows[0]?.stopped === true;
}

async function isCoworkerBudgetExhausted(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  agentTargets: readonly string[],
  commercialBudget: CommercialAiBudget | null,
): Promise<boolean> {
  const uuidTargets = agentTargets.filter((target) => UUID_RE.test(target));
  const primaryUuid = uuidTargets[0] ?? null;
  if (commercialBudget !== null) {
    const { rows } = await sql<{ spent: boolean }>`
      SELECT (
        EXISTS (
          SELECT 1 FROM ludy_kernel.budget_policy b
          WHERE b.org_id = ${ctx.orgId}::uuid
            AND b.hard_stop
            AND NOT (b.scope = 'org' AND b.updated_by = ${DEPLOYMENT_DEFAULT_SETTER}::uuid)
            AND (
              b.scope = 'org'
              OR (b.scope = 'module' AND b.target = 'kernel')
              OR (b.scope = 'agent' AND b.target = ANY (${uuidTargets}::text[]))
            )
            AND ludy_kernel.ai_budget_spent(b.org_id, b.scope, b.target)
              + ludy_kernel.ai_budget_reserved(b.org_id, b.scope, b.target) >= b.monthly_limit
        )
        OR (
          ludy_kernel.ai_budget_spent(${ctx.orgId}::uuid, 'org', '*')
          + ludy_kernel.ai_budget_reserved(${ctx.orgId}::uuid, 'org', '*')
          >= ${commercialCeilingSql(sql`${ctx.orgId}::uuid`, commercialBudget)}
        )
      ) AS spent`.execute(ctx.trx);
    return rows[0]?.spent === true;
  }
  const { rows } = await sql<{ spent: boolean }>`
    SELECT ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'kernel', ${primaryUuid}::uuid)
      OR EXISTS (
        SELECT 1 FROM ludy_kernel.budget_policy b
        WHERE b.org_id = ${ctx.orgId}::uuid
          AND (b.hard_stop OR (b.scope = 'org' AND b.updated_by = ${DEPLOYMENT_DEFAULT_SETTER}::uuid))
          AND (
            b.scope = 'org'
            OR (b.scope = 'module' AND b.target = 'kernel')
            OR (b.scope = 'agent' AND b.target = ANY (${uuidTargets}::text[]))
          )
          AND ludy_kernel.ai_budget_spent(b.org_id, b.scope, b.target)
            + ludy_kernel.ai_budget_reserved(b.org_id, b.scope, b.target) >= b.monthly_limit
      ) AS spent`.execute(ctx.trx);
  return rows[0]?.spent === true;
}

export type CoworkerMcpStatusScope = 'org' | 'member';

export interface CoworkerMcpStatusView {
  connected: boolean;
  scope: CoworkerMcpStatusScope;
}

export const coworkerMcpStatus = defineQuery({
  name: 'kernel.coworker.mcp_status',
  input: z.strictObject({}),
  access: ALL_ROLES,
  handler: async (ctx): Promise<CoworkerMcpStatusView> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp || !ctx.orgId) {
      return { connected: false, scope: 'member' };
    }
    const scope: CoworkerMcpStatusScope =
      ctx.role === 'owner' || ctx.role === 'admin' ? 'org' : 'member';
    // For owners/admins, only count standing company grants applicable to Vy (general org grants or coworker = 'gm'),
    // so a member's personal MCP grant or another coworker's scoped grant does not falsely mark Vy as connected.
    const { rows } =
      scope === 'org'
        ? await sql<{ connected: boolean }>`
            SELECT EXISTS (
              SELECT 1
              FROM ludy_kernel.mcp_grant_list() g
              LEFT JOIN ludy_kernel.mcp_grant_kinds() k ON k.id = g.id
              LEFT JOIN ludy_kernel.mcp_grant_coworkers() c ON c.id = g.id
              WHERE g.revoked_at IS NULL
                AND g.expires_at > pg_catalog.clock_timestamp()
                AND COALESCE(k.kind, 'company') = 'company'
                AND (c.coworker IS NULL OR c.coworker = 'gm')
                AND ludy_kernel.mcp_grant_standing(g.id, ${ctx.orgId}::uuid, g.user_id)
            ) AS connected
          `.execute(ctx.trx)
        : await sql<{ connected: boolean }>`
            SELECT EXISTS (
              SELECT 1
              FROM ludy_kernel.mcp_grant_list() g
              WHERE g.revoked_at IS NULL
                AND g.expires_at > pg_catalog.clock_timestamp()
                AND ludy_kernel.mcp_grant_standing(g.id, ${ctx.orgId}::uuid, g.user_id)
            ) AS connected
          `.execute(ctx.trx);
    return { connected: rows[0]?.connected === true, scope };
  },
});

export const coworkerEntitlementList = defineQuery({
  name: 'kernel.coworker.entitlement.list',
  input: z.object({ coworkerKey: zCoworkerKey.optional() }),
  access: ALL_ROLES,
  handler: async (ctx, input): Promise<{ entitlements: CoworkerEntitlementView[] }> => {
    let query = ctx.trx
      .selectFrom('ludy_kernel.org_coworker_entitlement')
      .select(['id', 'coworker_key', 'status', 'billing_entitled', 'external_agent_id', 'external_grant_id', 'external_grant_mode', 'updated_at', 'updated_by'])
      .where('org_id', '=', ctx.orgId);
    if (input.coworkerKey !== undefined) {
      query = query.where('coworker_key', '=', input.coworkerKey);
    }
    const rows = await query.orderBy('coworker_key').execute();
    return { entitlements: rows.map(toEntitlementView) };
  },
});

// Unified live readiness query across gm (Vy), finance (Ly), sales (Dy), and marketing (Uy) (#13531, #7289 follow-through).
// Consumed by the Vy Routine orchestrator and Routine Starter Gallery to show live readiness without exposing secrets or URLs.
export const coworkerReadinessList = defineQuery({
  name: 'kernel.coworker.readiness.list',
  input: z.object({}),
  access: ALL_ROLES,
  handler: async (ctx): Promise<CoworkerReadinessListResult> => {
    const [entitlements, offAppsList, { rows: globalRows }, { rows: switchRows }, { rows: grantRows }] =
      await Promise.all([
        ctx.trx
          .selectFrom('ludy_kernel.org_coworker_entitlement')
          .select([
            'id',
            'coworker_key',
            'status',
            'billing_entitled',
            'billing_disabled',
            'external_agent_id',
            'external_grant_id',
          ])
          .where('org_id', '=', ctx.orgId)
          .execute(),
        offAppsOf(ctx.trx, ctx.orgId),
        sql<{ killed: boolean }>`SELECT ludy_kernel.global_kill_switch_on('ai') AS killed`.execute(ctx.trx),
        sql<{ scope: string; target: string }>`
          SELECT scope, target
            FROM ludy_kernel.kill_switch
           WHERE org_id = ${ctx.orgId}::uuid
             AND released_at IS NULL
             AND scope IN ('org', 'module', 'agent')`.execute(ctx.trx),
        sql<{ grant_id: string; wake_bound: boolean }>`
          SELECT grant_id, wake_bound FROM ludy_kernel.coworker_company_grant_readiness()`.execute(ctx.trx),
      ]);

    const offApps = new Set(offAppsList);
    const globalAiKilled = globalRows[0]?.killed === true;
    const orgKillSwitch = switchRows.some((r) => r.scope === 'org');
    const killedModules = new Set(
      switchRows.filter((r) => r.scope === 'module').map((r) => r.target),
    );
    const killedAgents = new Set(
      switchRows.filter((r) => r.scope === 'agent').map((r) => r.target.toLowerCase()),
    );
    const entByKey = new Map(entitlements.map((e) => [e.coworker_key, e]));
    const activeCompanyGrants = new Map(
      grantRows.map((g) => [g.grant_id.toLowerCase(), g.wake_bound === true]),
    );

    const coworkers: CoworkerReadinessItem[] = NAMED_COWORKER_KEYS.map((key) => {
      const ent = entByKey.get(key);
      const externalAgentProvisioned = ent?.status === 'active' && ent.external_agent_id !== null;
      const grantWake =
        ent?.status === 'active' && ent.external_grant_id !== null
          ? activeCompanyGrants.get(ent.external_grant_id.toLowerCase())
          : undefined;
      const externalGrantReady = grantWake !== undefined;
      const wakeBound = grantWake === true;

      const appDisabled =
        key === 'finance'
          ? offApps.has('finance')
          : key === 'sales'
            ? offApps.has('crm')
            : key === 'marketing'
              ? offApps.has('social') && offApps.has('ads')
              : false;

      const moduleKilled =
        killedModules.has('kernel') ||
        (key === 'finance' && killedModules.has('finance')) ||
        (key === 'sales' && killedModules.has('crm')) ||
        (key === 'marketing' && (killedModules.has('social') || killedModules.has('ads')));

      const agentKilled =
        ent !== undefined &&
        (killedAgents.has(ent.id.toLowerCase()) ||
          (ent.external_agent_id !== null && killedAgents.has(ent.external_agent_id.toLowerCase())) ||
          (ent.external_grant_id !== null && killedAgents.has(ent.external_grant_id.toLowerCase())));

      let state: CoworkerReadinessState;
      if (orgKillSwitch || globalAiKilled || moduleKilled || agentKilled) {
        state = 'kill_switched';
      } else if (appDisabled) {
        state = 'app_disabled';
      } else if (
        ent?.billing_disabled === true ||
        (PAID_COWORKER_KEYS.has(key) && ent !== undefined && ent.billing_entitled === false)
      ) {
        state = 'billing_disabled';
      } else if (!ent) {
        state = key === 'gm' ? 'active_ready' : 'unhired';
      } else if (ent.status !== 'active') {
        state = 'unhired';
      } else if (ent.external_agent_id === null || ent.external_grant_id === null || !externalGrantReady) {
        state = 'provisioning';
      } else {
        state = 'active_ready';
      }

      return {
        coworkerKey: key,
        displayName: COWORKER_ROSTER[key],
        state,
        externalAgentProvisioned,
        externalGrantReady,
        wakeBound,
      };
    });

    return { coworkers };
  },
});

export const coworkerEntitlementManageCheck = defineQuery({
  name: 'kernel.coworker.entitlement.manage_check',
  input: z.object({ coworkerKey: zCoworkerKey }),
  access: ADMIN_ROLES,
  handler: async (ctx, input): Promise<{ entitlement: CoworkerEntitlementView | null; removalPending: boolean; billingDisabled: boolean }> => {
    requireUser(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_kernel.org_coworker_entitlement')
      .select(['id', 'coworker_key', 'status', 'billing_entitled', 'billing_disabled', 'external_agent_id', 'external_grant_id', 'external_grant_mode', 'removal_pending', 'updated_at', 'updated_by'])
      .where('org_id', '=', ctx.orgId)
      .where('coworker_key', '=', input.coworkerKey)
      .executeTakeFirst();
    return {
      entitlement: row ? toEntitlementView(row) : null,
      removalPending: row?.removal_pending === true,
      billingDisabled: row?.billing_disabled === true,
    };
  },
});

const buildCoworkerEntitlementSet = (options?: {
  billingSnapshot?: CoworkerBillingSnapshotPort | undefined;
  billingCommercial?: boolean | undefined;
}) => {
  const billingSnapshot = options?.billingSnapshot;
  const billingCommercial = options?.billingCommercial === true;
  return defineCommand({
  name: 'kernel.coworker.entitlement.set',
  input: z
    .object({
      coworkerKey: zCoworkerKey,
      status: zCoworkerEntitlementStatus,
      externalAgentId: zBoundedExternalId.nullable().optional(),
      externalGrantId: zBoundedExternalId.nullable().optional(),
      allowPendingGrant: z.boolean().optional(),
      allowPendingProvision: z.boolean().optional(),
      removalPending: z.boolean().optional(),
      onlyIfStatus: zCoworkerEntitlementStatus.optional(),
      expectedAgentId: zBoundedExternalId.nullable().optional(),
      expectedUpdatedAt: z.iso.datetime({ offset: true }).optional(),
      deletedAgentId: zBoundedExternalId.nullable().optional(),
      markRemovalIfDisabled: z.boolean().optional(),
      billingDisabled: z.boolean().optional(),
      externalGrantMode: zCoworkerExternalGrantMode.optional(),
    })
    .superRefine((val, issueCtx) => {
      if (val.status === 'active' && val.allowPendingProvision !== true) {
        if (!val.externalAgentId) {
          issueCtx.addIssue({
            code: 'custom',
            path: ['externalAgentId'],
            message: 'externalAgentId is required when status is active',
          });
        }
        if (!val.externalGrantId && val.allowPendingGrant !== true) {
          issueCtx.addIssue({
            code: 'custom',
            path: ['externalGrantId'],
            message: 'externalGrantId is required when status is active',
          });
        }
      }
    }),
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMIN_ROLES,
  writes: [
    tableWrite(COWORKER_TABLES, 'ludy_kernel', 'org_coworker_entitlement', [
      'org_id',
      'coworker_key',
      'status',
      'billing_entitled',
      'billing_disabled',
      'external_agent_id',
      'external_grant_id',
      'external_grant_mode',
      'removal_pending',
      'updated_at',
      'updated_by',
    ]),
  ],
  handler: async (ctx, input): Promise<CoworkerEntitlementView> => {
    const userId = requireUser(ctx);
    const externalAgentId = input.externalAgentId ?? null;
    const externalGrantId = input.externalGrantId ?? null;
    const removalPending = input.removalPending ?? false;
    // Truncate to millisecond precision and advance monotonically on every update so updatedAt.toISOString()
    // is a lossless, strictly increasing compare-and-set token across concurrent enable/disable toggles (#7289).
    const nowMsSql = sql<Date>`pg_catalog.date_trunc('millisecond', pg_catalog.clock_timestamp())`;
    const nextUpdatedAtSql = sql<Date>`GREATEST(pg_catalog.date_trunc('millisecond', pg_catalog.clock_timestamp()), pg_catalog.date_trunc('millisecond', ludy_kernel.org_coworker_entitlement.updated_at) + interval '1 millisecond')`;

    // Cloud manual-enable gate (#12738 Slice 1D, Section 4.5): resolve billing snapshot server-side BEFORE DB locks.
    // Note: when onlyIfStatus === 'active' (post-gateway reconciliation after a gateway POST), a concurrent revoke
    // or disable may have already turned the row disabled; we still defer the billing refusal until after the
    // onlyIfStatus cleanup branch below can record the newly created agent_id with removal_pending = true so no
    // external agent is ever orphaned.
    let paidSnap: CoworkerBillingSnapshotResult | null = null;
    const needsPaidBillingCheck =
      input.status === 'active' &&
      input.markRemovalIfDisabled !== true &&
      PAID_COWORKER_KEYS.has(input.coworkerKey);
    if (needsPaidBillingCheck) {
      paidSnap = await resolveCoworkerBillingSnapshot(billingSnapshot, ctx.orgId);
      if (input.onlyIfStatus !== 'active') {
        if (paidSnap.kind === 'fresh') {
          assertPaidCoworkerBillingEntitled(paidSnap, input.coworkerKey, { alreadyActiveAndEntitled: false });
        } else if (paidSnap.kind === 'stale' || paidSnap.kind === 'unavailable') {
          const existingState = await ctx.trx
            .selectFrom('ludy_kernel.org_coworker_entitlement')
            .select(['status', 'billing_entitled'])
            .where('org_id', '=', ctx.orgId)
            .where('coworker_key', '=', input.coworkerKey)
            .executeTakeFirst();
          assertPaidCoworkerBillingEntitled(paidSnap, input.coworkerKey, {
            alreadyActiveAndEntitled: existingState?.status === 'active' && existingState?.billing_entitled === true,
          });
        }
      }
    }

    // Ambiguous provision reconciliation: if a concurrent disable switched the row to disabled while an enable POST was in flight, ensure removal_pending = true so the sweep cleans up any agent the gateway may have created.
    if (input.markRemovalIfDisabled === true) {
      const current = await ctx.trx
        .selectFrom('ludy_kernel.org_coworker_entitlement')
        .select(['id', 'coworker_key', 'status', 'billing_entitled', 'external_agent_id', 'external_grant_id', 'external_grant_mode', 'removal_pending', 'updated_at', 'updated_by'])
        .where('org_id', '=', ctx.orgId)
        .where('coworker_key', '=', input.coworkerKey)
        .forUpdate()
        .executeTakeFirstOrThrow();
      if (current.status === 'disabled' && !current.removal_pending) {
        const updated = await ctx.trx
          .updateTable('ludy_kernel.org_coworker_entitlement')
          .set({ removal_pending: true, updated_at: nextUpdatedAtSql, updated_by: userId })
          .where('org_id', '=', ctx.orgId)
          .where('coworker_key', '=', input.coworkerKey)
          .returning(['id', 'coworker_key', 'status', 'billing_entitled', 'external_agent_id', 'external_grant_id', 'external_grant_mode', 'updated_at', 'updated_by'])
          .executeTakeFirstOrThrow();
        ctx.audit({ entitlement_id: updated.id, coworker_key: updated.coworker_key, status: updated.status, ambiguous_enable_marked_removal: true });
        return toEntitlementView(updated);
      }
      return toEntitlementView(current);
    }

    // Guarded post-gateway reconciliation: never overwrite a concurrent opposite admin toggle (#7289).
    if (input.onlyIfStatus !== undefined) {
      const current = await ctx.trx
        .selectFrom('ludy_kernel.org_coworker_entitlement')
        .select(['id', 'coworker_key', 'status', 'billing_entitled', 'external_agent_id', 'external_grant_id', 'external_grant_mode', 'updated_at', 'updated_by'])
        .where('org_id', '=', ctx.orgId)
        .where('coworker_key', '=', input.coworkerKey)
        .forUpdate()
        .executeTakeFirst();

      if (
        current &&
        current.status === input.onlyIfStatus &&
        (input.expectedAgentId !== undefined || input.expectedUpdatedAt !== undefined)
      ) {
        // Compare-and-set on (external_agent_id, updated_at): never overwrite a newer toggle or agent id recorded by a concurrent enable or sweep,
        // unless this disable just deleted that exact agent id (deletedAgentId), or an active enable is filling a missing grant on the same agent id.
        const currentId = current.external_agent_id ?? null;
        const matchesExpectedAgent = input.expectedAgentId === undefined || currentId === input.expectedAgentId;
        const matchesExpectedUpdatedAt =
          input.expectedUpdatedAt === undefined || current.updated_at.toISOString() === input.expectedUpdatedAt;
        const matchesExpected = matchesExpectedAgent && matchesExpectedUpdatedAt;
        const matchesDeleted =
          input.onlyIfStatus === 'disabled' &&
          input.deletedAgentId !== undefined &&
          input.deletedAgentId !== null &&
          currentId === input.deletedAgentId;
        const matchesSameAgentFillingGrant =
          input.onlyIfStatus === 'active' &&
          input.status === 'active' &&
          externalAgentId !== null &&
          currentId === externalAgentId &&
          current.external_grant_id === null &&
          externalGrantId !== null;
        if (!matchesExpected && !matchesDeleted && !matchesSameAgentFillingGrant) {
          return toEntitlementView(current);
        }
      }
      if (current && current.status === 'disabled' && input.onlyIfStatus === 'disabled' && input.status === 'disabled') {
        // Guard against wiping a brand-new external_agent_id recorded by a concurrent enable while this disable's GET/DELETE was in flight.
        if (input.expectedAgentId === undefined && (current.external_agent_id ?? null) !== (input.deletedAgentId ?? null)) {
          return toEntitlementView(current);
        }
      }
      if (current && current.status !== input.onlyIfStatus) {
        // Concurrent disable won while enable POST was in flight: record the newly created agent_id on the disabled row so the sweep deletes it.
        if (input.onlyIfStatus === 'active' && current.status === 'disabled' && externalAgentId !== null) {
          const updated = await ctx.trx
            .updateTable('ludy_kernel.org_coworker_entitlement')
            .set({
              external_agent_id: externalAgentId,
              external_grant_id: externalGrantId,
              removal_pending: true,
              updated_at: nextUpdatedAtSql,
              updated_by: userId,
            })
            .where('org_id', '=', ctx.orgId)
            .where('coworker_key', '=', input.coworkerKey)
            .returning(['id', 'coworker_key', 'status', 'billing_entitled', 'external_agent_id', 'external_grant_id', 'external_grant_mode', 'updated_at', 'updated_by'])
            .executeTakeFirstOrThrow();
          ctx.audit({ entitlement_id: updated.id, coworker_key: updated.coworker_key, status: updated.status, concurrent_disable_kept: true });
          return toEntitlementView(updated);
        }
        // Concurrent enable won while disable DELETE was in flight: if the active row points at the deleted agent, clear its ids so the sweep re-provisions a fresh live agent.
        if (
          input.onlyIfStatus === 'disabled' &&
          current.status === 'active' &&
          input.deletedAgentId &&
          current.external_agent_id === input.deletedAgentId
        ) {
          const reset = await ctx.trx
            .updateTable('ludy_kernel.org_coworker_entitlement')
            .set({
              external_agent_id: null,
              external_grant_id: null,
              removal_pending: false,
              updated_at: nextUpdatedAtSql,
              updated_by: userId,
            })
            .where('org_id', '=', ctx.orgId)
            .where('coworker_key', '=', input.coworkerKey)
            .returning(['id', 'coworker_key', 'status', 'billing_entitled', 'external_agent_id', 'external_grant_id', 'external_grant_mode', 'updated_at', 'updated_by'])
            .executeTakeFirstOrThrow();
          ctx.audit({ entitlement_id: reset.id, coworker_key: reset.coworker_key, status: reset.status, deleted_agent_reset: true });
          return toEntitlementView(reset);
        }
        return toEntitlementView(current);
      }
      // Row is still active (or absent): now enforce the deferred billing check for onlyIfStatus === 'active'.
      if (needsPaidBillingCheck && paidSnap !== null && input.onlyIfStatus === 'active') {
        assertPaidCoworkerBillingEntitled(paidSnap, input.coworkerKey, {
          alreadyActiveAndEntitled: current?.status === 'active' && current?.billing_entitled === true,
        });
      }
    }

    const markBillingEntitled =
      paidSnap?.kind === 'fresh' ||
      paidSnap?.kind === 'self_host' ||
      (input.status === 'active' && !PAID_COWORKER_KEYS.has(input.coworkerKey));
    const nextBillingDisabled = input.status === 'disabled' ? (input.billingDisabled ?? false) : false;
    const initialBillingEntitled =
      input.status === 'active' || !PAID_COWORKER_KEYS.has(input.coworkerKey) || !billingCommercial;
    const row = await ctx.trx
      .insertInto('ludy_kernel.org_coworker_entitlement')
      .values({
        org_id: ctx.orgId,
        coworker_key: input.coworkerKey,
        status: input.status,
        billing_entitled: initialBillingEntitled,
        billing_disabled: nextBillingDisabled,
        external_agent_id: externalAgentId,
        external_grant_id: externalGrantId,
        external_grant_mode: input.externalGrantMode ?? 'member',
        removal_pending: removalPending,
        updated_at: nowMsSql,
        updated_by: userId,
      })
      .onConflict((oc) =>
        oc.columns(['org_id', 'coworker_key']).doUpdateSet({
          status: input.status,
          ...(markBillingEntitled ? { billing_entitled: true } : {}),
          billing_disabled: nextBillingDisabled,
          external_agent_id: externalAgentId,
          external_grant_id: externalGrantId,
          external_grant_mode:
            input.externalGrantMode !== undefined
              ? input.externalGrantMode
              : sql<CoworkerExternalGrantMode>`CASE WHEN ludy_kernel.org_coworker_entitlement.external_grant_id IS NOT DISTINCT FROM ${externalGrantId} THEN ludy_kernel.org_coworker_entitlement.external_grant_mode ELSE 'member' END`,
          removal_pending: removalPending,
          updated_at: nextUpdatedAtSql,
          updated_by: userId,
        }),
      )
      .returning(['id', 'coworker_key', 'status', 'billing_entitled', 'external_agent_id', 'external_grant_id', 'external_grant_mode', 'updated_at', 'updated_by'])
      .executeTakeFirstOrThrow();
    ctx.audit({
      entitlement_id: row.id,
      coworker_key: row.coworker_key,
      status: row.status,
      billing_entitled: row.billing_entitled,
      external_grant_mode: row.external_grant_mode,
      ...(row.external_agent_id ? { external_agent_id: row.external_agent_id } : {}),
      ...(row.external_grant_id ? { external_grant_id: row.external_grant_id } : {}),
    });
    if (
      PAID_COWORKER_KEYS.has(row.coworker_key as OrgCoworkerKey) &&
      (row.status !== 'active' || row.billing_entitled === false)
    ) {
      await ctx.run('kernel.vy.routine.halt_for_coworker', {
        coworkerKey: row.coworker_key as 'finance' | 'sales' | 'marketing',
      });
    }
    return toEntitlementView(row);
  },
  });
};
export const coworkerEntitlementSet = buildCoworkerEntitlementSet();

// System-only billing coworker reconciler (#12738 Slice 1D, docs/plan/ludy-cloud-billing-entitlements.md Section 4.5).
// Called by the worker sweep strictly on fresh snapshots (when BILLING_ENTITLEMENTS_URL is configured):
// - active === true: sets billing_entitled = true; if newly created (never manually disabled by an admin), sets
//   status = 'active' and external_grant_mode = 'company' (so the #7289 sweep provisions it). If an admin previously
//   disabled the row, updates billing_entitled = true only and respects the admin's disabled choice.
// - active === false: sets billing_entitled = false, status = 'disabled', and removal_pending = true whenever
//   external_agent_id IS NOT NULL so the #7289 sweep tears down the external agent cleanly.
export const coworkerEntitlementReconcile = defineCommand({
  name: 'kernel.coworker.entitlement.reconcile',
  input: z.strictObject({
    coworkers: z
      .array(
        z.strictObject({
          coworkerKey: zCoworkerKey,
          active: z.boolean(),
        }),
      )
      .min(1)
      .max(16),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  writes: [
    tableWrite(COWORKER_TABLES, 'ludy_kernel', 'org_coworker_entitlement', [
      'org_id',
      'coworker_key',
      'status',
      'billing_entitled',
      'billing_disabled',
      'external_agent_id',
      'external_grant_id',
      'external_grant_mode',
      'removal_pending',
      'updated_at',
    ]),
  ],
  handler: async (
    ctx,
    input,
  ): Promise<{ activated: number; entitled: number; revoked: number; unchanged: number }> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới thực hiện được việc này');
    }
    const nowMsSql = sql<Date>`pg_catalog.date_trunc('millisecond', pg_catalog.clock_timestamp())`;
    const nextUpdatedAtSql = sql<Date>`GREATEST(pg_catalog.date_trunc('millisecond', pg_catalog.clock_timestamp()), pg_catalog.date_trunc('millisecond', ludy_kernel.org_coworker_entitlement.updated_at) + interval '1 millisecond')`;

    let activated = 0;
    let entitled = 0;
    let revoked = 0;
    let unchanged = 0;

    // Deduplicate by coworkerKey preserving the last entry.
    const byKey = new Map<OrgCoworkerKey, boolean>();
    for (const item of input.coworkers) {
      byKey.set(item.coworkerKey, item.active);
    }

    for (const [coworkerKey, active] of byKey) {
      const existing = await ctx.trx
        .selectFrom('ludy_kernel.org_coworker_entitlement')
        .select(['id', 'status', 'billing_entitled', 'billing_disabled', 'external_agent_id', 'removal_pending'])
        .where('org_id', '=', ctx.orgId)
        .where('coworker_key', '=', coworkerKey)
        .forUpdate()
        .executeTakeFirst();

      if (active) {
        if (!existing) {
          await ctx.trx
            .insertInto('ludy_kernel.org_coworker_entitlement')
            .values({
              org_id: ctx.orgId,
              coworker_key: coworkerKey,
              status: 'active',
              billing_entitled: true,
              billing_disabled: false,
              external_grant_mode: 'company',
              removal_pending: false,
              updated_at: nowMsSql,
            })
            .execute();
          activated += 1;
        } else if (existing.status === 'disabled' && existing.billing_disabled) {
          // Previously disabled by billing (lapse -> renewal or founding-trial conversion): restore active and clear
          // possibly-deleted external ids so the idempotent #7289 provisioning sweep rebinds a live company-grant agent.
          await ctx.trx
            .updateTable('ludy_kernel.org_coworker_entitlement')
            .set({
              status: 'active',
              billing_entitled: true,
              billing_disabled: false,
              external_agent_id: null,
              external_grant_id: null,
              external_grant_mode: 'company',
              removal_pending: false,
              updated_at: nextUpdatedAtSql,
            })
            .where('org_id', '=', ctx.orgId)
            .where('coworker_key', '=', coworkerKey)
            .execute();
          activated += 1;
        } else if (!existing.billing_entitled || existing.billing_disabled) {
          // Admin previously disabled the row (billing_disabled = false): update billing_entitled = true ONLY
          // and respect the admin's disabled choice.
          await ctx.trx
            .updateTable('ludy_kernel.org_coworker_entitlement')
            .set({
              billing_entitled: true,
              billing_disabled: false,
              updated_at: nextUpdatedAtSql,
            })
            .where('org_id', '=', ctx.orgId)
            .where('coworker_key', '=', coworkerKey)
            .execute();
          entitled += 1;
        } else {
          unchanged += 1;
        }
      } else {
        if (!existing) {
          unchanged += 1;
        } else {
          // Mark removal_pending = true whenever an external_agent_id is stored OR the row was active
          // (so an in-flight enable whose gateway POST finishes concurrently cannot orphan an unpaid agent).
          const wasActive = existing.status === 'active';
          const nextRemovalPending =
            existing.external_agent_id !== null || wasActive ? true : existing.removal_pending;
          const nextBillingDisabled = wasActive ? true : existing.billing_disabled;
          if (
            existing.billing_entitled === false &&
            existing.status === 'disabled' &&
            existing.billing_disabled === nextBillingDisabled &&
            existing.removal_pending === nextRemovalPending
          ) {
            unchanged += 1;
          } else {
            await ctx.trx
              .updateTable('ludy_kernel.org_coworker_entitlement')
              .set({
                billing_entitled: false,
                billing_disabled: nextBillingDisabled,
                status: 'disabled',
                removal_pending: nextRemovalPending,
                updated_at: nextUpdatedAtSql,
              })
              .where('org_id', '=', ctx.orgId)
              .where('coworker_key', '=', coworkerKey)
              .execute();
            revoked += 1;
            if (PAID_COWORKER_KEYS.has(coworkerKey)) {
              await ctx.run('kernel.vy.routine.halt_for_coworker', {
                coworkerKey: coworkerKey as 'finance' | 'sales' | 'marketing',
              });
            }
          }
        }
      }
    }

    ctx.audit({ activated, entitled, revoked, unchanged });
    return { activated, entitled, revoked, unchanged };
  },
});

// What the worker's provisioning sweep records after the agent gateway answered (#7278, #7289, #5673), in the org's system context: no person runs it, and it never overrides a person's decision.
//  - 'provisioned': the org's row is created active with the agent id (and grant id when returned), or, when it is active or disabled and holds no agent id yet, gets the agent id and fills any missing grant id (a disabled row stays disabled, so the next pass ends that agent; an existing grant id is kept); when an active row already holds the same agent id and has no grant id yet, a returned grant id fills it; a row that holds another agent id or already has a grant id is left as it is;
//  - 'removed': the agent of a row that holds that same agent id (or had removal_pending with no agent id) is gone, so its ids and removal_pending are cleared when the row is still disabled or its org is offboarding; if a concurrent re-enable left an active row pointing at that exact deleted agent id, its ids are reset to null so the next sweep re-provisions a fresh live agent.
export const coworkerProvisionRecord = defineCommand({
  name: 'kernel.coworker.provision.record',
  input: z.strictObject({
    coworkerKey: zCoworkerKey.default('gm'),
    outcome: z.enum(['provisioned', 'removed', 'ambiguous_provision']),
    externalAgentId: zBoundedExternalId.nullable().optional(),
    externalGrantId: zBoundedExternalId.nullable().optional(),
    expectedAgentId: zBoundedExternalId.nullable().optional(),
    removedAgentId: zBoundedExternalId.nullable().optional(),
    resetActiveIfDeleted: z.boolean().optional(),
  }).superRefine((val, issueCtx) => {
    if (val.outcome === 'provisioned' && !val.externalAgentId) {
      issueCtx.addIssue({ code: 'custom', path: ['externalAgentId'], message: 'externalAgentId is required' });
    }
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  writes: [
    tableWrite(COWORKER_TABLES, 'ludy_kernel', 'org_coworker_entitlement', [
      'org_id',
      'coworker_key',
      'status',
      'external_agent_id',
      'external_grant_id',
      'external_grant_mode',
      'removal_pending',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<{ recorded: boolean }> => {
    if (input.outcome === 'ambiguous_provision') {
      const marked = await ctx.trx
        .updateTable('ludy_kernel.org_coworker_entitlement')
        .set({ removal_pending: true, updated_at: sql<Date>`pg_catalog.now()` })
        .where('org_id', '=', ctx.orgId)
        .where('coworker_key', '=', input.coworkerKey)
        .where('status', '=', 'disabled')
        .where('removal_pending', '=', false)
        .returning('id')
        .executeTakeFirst();
      ctx.audit({ coworker_key: input.coworkerKey, outcome: input.outcome, recorded: marked !== undefined });
      return { recorded: marked !== undefined };
    }
    if (input.outcome === 'provisioned') {
      const grantId = input.externalGrantId ?? null;
      const row = await ctx.trx
        .insertInto('ludy_kernel.org_coworker_entitlement')
        .values({
          org_id: ctx.orgId,
          coworker_key: input.coworkerKey,
          status: 'active',
          external_agent_id: input.externalAgentId ?? null,
          external_grant_id: grantId,
          external_grant_mode: 'company',
          removal_pending: false,
          updated_at: sql<Date>`pg_catalog.now()`,
        })
        .onConflict((oc) =>
          oc
            .columns(['org_id', 'coworker_key'])
            .doUpdateSet({
              external_agent_id: input.externalAgentId ?? null,
              external_grant_id:
                grantId !== null
                  ? sql<string | null>`COALESCE(ludy_kernel.org_coworker_entitlement.external_grant_id, ${grantId})`
                  : sql<string | null>`ludy_kernel.org_coworker_entitlement.external_grant_id`,
              external_grant_mode: sql<CoworkerExternalGrantMode>`CASE WHEN ludy_kernel.org_coworker_entitlement.external_grant_id IS NULL THEN 'company' ELSE ludy_kernel.org_coworker_entitlement.external_grant_mode END`,
              updated_at: sql<Date>`pg_catalog.now()`,
            })
            .where((eb) =>
              eb.or([
                eb.and([
                  eb('ludy_kernel.org_coworker_entitlement.status', 'in', ['active', 'disabled']),
                  eb('ludy_kernel.org_coworker_entitlement.external_agent_id', 'is', null),
                ]),
                ...(grantId !== null
                  ? [
                      eb.and([
                        eb('ludy_kernel.org_coworker_entitlement.status', '=', 'active'),
                        eb('ludy_kernel.org_coworker_entitlement.external_agent_id', '=', input.externalAgentId ?? ''),
                        eb('ludy_kernel.org_coworker_entitlement.external_grant_id', 'is', null),
                      ]),
                    ]
                  : []),
                ...(input.expectedAgentId
                  ? [
                      eb.and([
                        eb('ludy_kernel.org_coworker_entitlement.status', '=', 'active'),
                        eb('ludy_kernel.org_coworker_entitlement.external_agent_id', '=', input.expectedAgentId),
                        eb('ludy_kernel.org_coworker_entitlement.external_grant_id', 'is', null),
                      ]),
                    ]
                  : []),
              ]),
            ),
        )
        .returning('id')
        .executeTakeFirst();
      ctx.audit({ coworker_key: input.coworkerKey, outcome: input.outcome, recorded: row !== undefined });
      return { recorded: row !== undefined };
    }
    const targetAgentId = input.externalAgentId ?? null;
    if (targetAgentId !== null) {
      const cleared = await ctx.trx
        .updateTable('ludy_kernel.org_coworker_entitlement')
        .set({ external_agent_id: null, external_grant_id: null, external_grant_mode: 'member', removal_pending: false, updated_at: sql<Date>`pg_catalog.now()` })
        .where('org_id', '=', ctx.orgId)
        .where('coworker_key', '=', input.coworkerKey)
        .where('external_agent_id', '=', targetAgentId)
        // A disabled row, or any row of an org that is offboarding (it is leaving, so its agent is ended whatever the row says; the row's status is not touched).
        .where((eb) =>
          eb.or([
            eb('status', '=', 'disabled'),
            eb.exists(eb.selectFrom('ludy_kernel.tenant as t').select('t.org_id').whereRef('t.org_id', '=', 'ludy_kernel.org_coworker_entitlement.org_id').where('t.status', '=', 'offboarding')),
          ]),
        )
        .returning('id')
        .executeTakeFirst();
      if (cleared !== undefined) {
        ctx.audit({ coworker_key: input.coworkerKey, outcome: input.outcome, recorded: true });
        return { recorded: true };
      }
      // If an admin concurrently re-enabled this row pointing at the exact agent we just deleted, reset its ids (keeping status = 'active') so the next sweep re-provisions a fresh live agent.
      const resetTargetId = input.removedAgentId ?? targetAgentId;
      if (input.resetActiveIfDeleted === true && resetTargetId !== null) {
        const reset = await ctx.trx
          .updateTable('ludy_kernel.org_coworker_entitlement')
          .set({ external_agent_id: null, external_grant_id: null, external_grant_mode: 'member', removal_pending: false, updated_at: sql<Date>`pg_catalog.now()` })
          .where('org_id', '=', ctx.orgId)
          .where('coworker_key', '=', input.coworkerKey)
          .where('status', '=', 'active')
          .where('external_agent_id', '=', resetTargetId)
          .returning('id')
          .executeTakeFirst();
        if (reset !== undefined) {
          ctx.audit({ coworker_key: input.coworkerKey, outcome: input.outcome, recorded: true, active_deleted_agent_reset: true });
          return { recorded: true };
        }
      }
      ctx.audit({ coworker_key: input.coworkerKey, outcome: input.outcome, recorded: false });
      return { recorded: false };
    }
    // Null-id removal (a pending agent disabled before getting an agent_id, or an offboarding org with removal_pending): clear removal_pending without altering status.
    // Also clear a disabled/offboarding row if a concurrent enable recorded the exact removedAgentId we just deleted.
    const clearedNull = await ctx.trx
      .updateTable('ludy_kernel.org_coworker_entitlement')
      .set({
        external_agent_id: null,
        external_grant_id: null,
        external_grant_mode: 'member',
        removal_pending: false,
        updated_at: sql<Date>`pg_catalog.now()`,
      })
      .where('org_id', '=', ctx.orgId)
      .where('coworker_key', '=', input.coworkerKey)
      .where((eb) =>
        input.removedAgentId
          ? eb.or([eb('external_agent_id', 'is', null), eb('external_agent_id', '=', input.removedAgentId)])
          : eb('external_agent_id', 'is', null),
      )
      .where('removal_pending', '=', true)
      .where((eb) =>
        eb.or([
          eb('status', '=', 'disabled'),
          eb.exists(eb.selectFrom('ludy_kernel.tenant as t').select('t.org_id').whereRef('t.org_id', '=', 'ludy_kernel.org_coworker_entitlement.org_id').where('t.status', '=', 'offboarding')),
        ]),
      )
      .returning('id')
      .executeTakeFirst();
    if (clearedNull !== undefined) {
      ctx.audit({ coworker_key: input.coworkerKey, outcome: input.outcome, recorded: true });
      return { recorded: true };
    }
    // If a concurrent re-enable stored the exact agent id we just deleted during a null-id removal, reset its ids so the next sweep re-provisions a fresh live agent.
    if (input.resetActiveIfDeleted === true && input.removedAgentId) {
      const resetNullRace = await ctx.trx
        .updateTable('ludy_kernel.org_coworker_entitlement')
        .set({ external_agent_id: null, external_grant_id: null, external_grant_mode: 'member', removal_pending: false, updated_at: sql<Date>`pg_catalog.now()` })
        .where('org_id', '=', ctx.orgId)
        .where('coworker_key', '=', input.coworkerKey)
        .where('status', '=', 'active')
        .where('external_agent_id', '=', input.removedAgentId)
        .returning('id')
        .executeTakeFirst();
      if (resetNullRace !== undefined) {
        ctx.audit({ coworker_key: input.coworkerKey, outcome: input.outcome, recorded: true, active_deleted_agent_reset: true });
        return { recorded: true };
      }
    }
    ctx.audit({ coworker_key: input.coworkerKey, outcome: input.outcome, recorded: false });
    return { recorded: false };
  },
});

const zCoworkerProvisionNotifyInput = z.discriminatedUnion('state', [
  z.strictObject({
    state: z.literal('stuck'),
    action: z.enum(['provision', 'remove']),
    coworkerKey: zCoworkerKey.default('gm'),
  }),
  z.strictObject({
    state: z.literal('recovered'),
    coworkerKey: zCoworkerKey.default('gm'),
  }),
]);

// What the worker's provisioning sweep tells the org's owners and admins about a coworker that keeps failing (#7660, #7289), in the org's system context:
//  - 'stuck': the sweep failed this many tries for the role (the same threshold as its STUCK log line): one notice, kernel.coworker_provision_stuck, naming only what failed ('provision' or 'remove');
//    the key is per role and action, so a repeat call while the notice exists adds nothing;
//  - 'recovered': the sweep succeeded for a role that had failed before, so its notice goes without clearing another role's active notice.
// The input names no gateway text and no agent id, and the notice is not one a member can turn off.
export const coworkerProvisionNotify = defineCommand({
  name: 'kernel.coworker.provision.notify',
  input: zCoworkerProvisionNotifyInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ told: number; cleared: number }> => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới thực hiện được việc này');
    const rolePrefix = input.coworkerKey === 'gm' ? 'coworker_provision_stuck' : `coworker_provision_stuck:${input.coworkerKey}`;
    if (input.state === 'stuck') {
      const told = await notifyMembers(ctx, {
        kind: COWORKER_PROVISION_STUCK,
        users: await ownersAndAdmins(ctx),
        key: `${rolePrefix}:${input.action}`,
        required: true,
        detail: input.coworkerKey === 'gm' ? { action: input.action } : { action: input.action, coworkerKey: input.coworkerKey },
      });
      ctx.audit({ state: input.state, action: input.action, coworker_key: input.coworkerKey, told });
      return { told, cleared: 0 };
    }
    const keys = [`${rolePrefix}:provision`, `${rolePrefix}:remove`];
    const cleared = await sql`
      DELETE FROM ludy_kernel.notification
      WHERE org_id = ${ctx.orgId}
        AND kind = ${COWORKER_PROVISION_STUCK}
        AND dedupe_key = ANY(${keys}::text[])`.execute(ctx.trx);
    const count = Number(cleared.numAffectedRows ?? 0);
    ctx.audit({ state: input.state, coworker_key: input.coworkerKey, cleared: count });
    return { told: 0, cleared: count };
  },
});

export const coworkerThreadList = defineQuery({
  name: 'kernel.coworker.thread.list',
  input: z
    .object({
      coworkerKey: zCoworkerKey.optional(),
      includeArchived: z.boolean().optional(),
      taskId: zId.optional(),
      proposalId: zId.optional(),
      channelId: zId.optional(),
      limit: z.number().int().min(1).max(100).optional(),
    })
    .refine((val) => !(val.taskId && val.proposalId), 'cannot filter by both taskId and proposalId'),
  access: ALL_ROLES,
  handler: async (ctx, input): Promise<{ threads: CoworkerThreadView[] }> => {
    const userId = requireUser(ctx);
    let query = ctx.trx
      .selectFrom('ludy_kernel.member_coworker_thread')
      .select(THREAD_SELECT_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('member_user_id', '=', userId);
    if (input.coworkerKey !== undefined) {
      query = query.where('coworker_key', '=', input.coworkerKey);
    }
    if (!input.includeArchived) {
      query = query.where('archived_at', 'is', null);
    }
    if (input.taskId !== undefined) {
      query = query.where('task_id', '=', input.taskId);
    }
    if (input.proposalId !== undefined) {
      query = query.where('proposal_id', '=', input.proposalId);
    }
    if (input.channelId !== undefined) {
      query = query.where('channel_id', '=', input.channelId);
    }
    const rows = await query
      .orderBy(sql`pinned_at DESC NULLS LAST`)
      .orderBy('updated_at', 'desc')
      .orderBy('id', 'desc')
      .limit(input.limit ?? 50)
      .execute();
    return { threads: rows.map(toThreadView) };
  },
});

export const coworkerThreadGet = defineQuery({
  name: 'kernel.coworker.thread.get',
  input: z.object({
    threadId: zId,
    coworkerKey: zCoworkerKey.optional(),
  }),
  access: ALL_ROLES,
  handler: async (ctx, input): Promise<CoworkerThreadView> => {
    const userId = requireUser(ctx);
    let query = ctx.trx
      .selectFrom('ludy_kernel.member_coworker_thread')
      .select(THREAD_SELECT_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('member_user_id', '=', userId)
      .where('id', '=', input.threadId);
    if (input.coworkerKey !== undefined) {
      query = query.where('coworker_key', '=', input.coworkerKey);
    }
    const row = await query.executeTakeFirst();
    if (!row) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy cuộc trò chuyện này');
    }
    return toThreadView(row);
  },
});

export const coworkerThreadCreate = defineCommand({
  name: 'kernel.coworker.thread.create',
  input: z
    .object({
      coworkerKey: zCoworkerKey,
      externalAgentId: zBoundedExternalId,
      externalSessionId: zBoundedExternalId,
      title: zOptionalTitle.nullable().optional(),
      taskId: zId.nullable().optional(),
      proposalId: zId.nullable().optional(),
      channelId: zId.nullable().optional(),
    })
    .refine(
      (val) => !(val.taskId && val.proposalId),
      'a thread can be linked to at most one subject (taskId or proposalId)',
    ),
  risk: 'R1',
  sideEffect: 'internal',
  access: ALL_ROLES,
  writes: [
    tableWrite(COWORKER_TABLES, 'ludy_kernel', 'member_coworker_thread', [
      'org_id',
      'member_user_id',
      'coworker_key',
      'external_agent_id',
      'external_session_id',
      'title',
      'task_id',
      'proposal_id',
      'channel_id',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<CoworkerThreadView> => {
    const userId = requireUser(ctx);
    await requireVyUse(ctx);
    const title = sanitizeCoworkerThreadTitle(input.title);
    if (input.channelId !== undefined && input.channelId !== null) {
      const ownedChannel = await ctx.trx
        .selectFrom('ludy_kernel.member_vy_channel')
        .select(['id', 'archived_at'])
        .where('org_id', '=', ctx.orgId)
        .where('member_user_id', '=', userId)
        .where('id', '=', input.channelId)
        .executeTakeFirst();
      if (!ownedChannel || ownedChannel.archived_at !== null) {
        throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy kênh công việc này');
      }
    }
    let row;
    try {
      row = await ctx.trx
        .insertInto('ludy_kernel.member_coworker_thread')
        .values({
          org_id: ctx.orgId,
          member_user_id: userId,
          coworker_key: input.coworkerKey,
          external_agent_id: input.externalAgentId,
          external_session_id: input.externalSessionId,
          title,
          task_id: input.taskId ?? null,
          proposal_id: input.proposalId ?? null,
          channel_id: input.channelId ?? null,
          updated_at: sql<Date>`pg_catalog.now()`,
        })
        .returning(THREAD_SELECT_COLUMNS)
        .executeTakeFirstOrThrow();
    } catch (error) {
      mapThreadSubjectWriteError(error, Boolean(input.taskId || input.proposalId || input.channelId));
    }
    ctx.audit({
      thread_id: row.id,
      coworker_key: row.coworker_key,
      external_agent_id: row.external_agent_id,
      external_session_id: row.external_session_id,
      ...(row.task_id ? { task_id: row.task_id } : {}),
      ...(row.proposal_id ? { proposal_id: row.proposal_id } : {}),
      ...(row.channel_id ? { channel_id: row.channel_id } : {}),
    });
    return toThreadView(row);
  },
});

export const coworkerThreadUpdate = defineCommand({
  name: 'kernel.coworker.thread.update',
  input: z
    .object({
      threadId: zId,
      coworkerKey: zCoworkerKey.optional(),
      title: zOptionalTitle.nullable().optional(),
      archived: z.boolean().optional(),
      pinned: z.boolean().optional(),
      taskId: zId.nullable().optional(),
      proposalId: zId.nullable().optional(),
      channelId: zId.nullable().optional(),
      touch: z.boolean().optional(),
    })
    .refine(
      (val) =>
        val.title !== undefined ||
        val.archived !== undefined ||
        val.pinned !== undefined ||
        val.taskId !== undefined ||
        val.proposalId !== undefined ||
        val.channelId !== undefined ||
        val.touch === true,
      'at least one field (title, archived, pinned, taskId, proposalId, channelId, or touch) is required',
    )
    .refine(
      (val) => !(val.taskId && val.proposalId),
      'a thread can be linked to at most one subject (taskId or proposalId)',
    ),
  risk: 'R1',
  sideEffect: 'internal',
  access: ALL_ROLES,
  writes: [
    tableWrite(COWORKER_TABLES, 'ludy_kernel', 'member_coworker_thread', [
      'title',
      'archived_at',
      'pinned_at',
      'task_id',
      'proposal_id',
      'channel_id',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<CoworkerThreadView> => {
    const userId = requireUser(ctx);
    if (input.channelId !== undefined && input.channelId !== null) {
      await requireVyUse(ctx);
      const ownedChannel = await ctx.trx
        .selectFrom('ludy_kernel.member_vy_channel')
        .select(['id', 'archived_at'])
        .where('org_id', '=', ctx.orgId)
        .where('member_user_id', '=', userId)
        .where('id', '=', input.channelId)
        .executeTakeFirst();
      if (!ownedChannel || ownedChannel.archived_at !== null) {
        throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy kênh công việc này');
      }
    }
    const shouldBumpUpdatedAt =
      input.title !== undefined ||
      input.archived !== undefined ||
      input.taskId !== undefined ||
      input.proposalId !== undefined ||
      input.channelId !== undefined ||
      input.touch === true;
    const setValues: UpdateObject<Database, 'ludy_kernel.member_coworker_thread'> = {
      ...(input.title !== undefined ? { title: sanitizeCoworkerThreadTitle(input.title) } : {}),
      ...(input.archived !== undefined
        ? { archived_at: input.archived ? sql<Date>`COALESCE(archived_at, pg_catalog.now())` : null }
        : {}),
      ...(input.pinned !== undefined
        ? { pinned_at: input.pinned ? sql<Date>`COALESCE(pinned_at, pg_catalog.now())` : null }
        : {}),
      ...(input.taskId !== undefined
        ? { task_id: input.taskId, ...(input.taskId !== null && input.proposalId === undefined ? { proposal_id: null } : {}) }
        : {}),
      ...(input.proposalId !== undefined
        ? { proposal_id: input.proposalId, ...(input.proposalId !== null && input.taskId === undefined ? { task_id: null } : {}) }
        : {}),
      ...(input.channelId !== undefined ? { channel_id: input.channelId } : {}),
      ...(shouldBumpUpdatedAt ? { updated_at: sql<Date>`pg_catalog.now()` } : {}),
    };
    let updateQuery = ctx.trx
      .updateTable('ludy_kernel.member_coworker_thread')
      .set(setValues)
      .where('org_id', '=', ctx.orgId)
      .where('member_user_id', '=', userId)
      .where('id', '=', input.threadId);
    if (input.coworkerKey !== undefined) {
      updateQuery = updateQuery.where('coworker_key', '=', input.coworkerKey);
    }
    let row;
    try {
      row = await updateQuery.returning(THREAD_SELECT_COLUMNS).executeTakeFirst();
    } catch (error) {
      mapThreadSubjectWriteError(error, Boolean(input.taskId || input.proposalId || input.channelId));
    }
    if (!row) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy cuộc trò chuyện này');
    }
    ctx.audit({
      thread_id: row.id,
      coworker_key: row.coworker_key,
      ...(input.title !== undefined ? { title_updated: true } : {}),
      ...(input.archived !== undefined ? { archived: input.archived } : {}),
      ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
      ...(input.taskId !== undefined ? { task_id: row.task_id } : {}),
      ...(input.proposalId !== undefined ? { proposal_id: row.proposal_id } : {}),
      ...(input.channelId !== undefined ? { channel_id: row.channel_id } : {}),
    });
    return toThreadView(row);
  },
});

export const coworkerThreadArchive = defineCommand({
  name: 'kernel.coworker.thread.archive',
  input: z.object({ threadId: zId }),
  risk: 'R1',
  sideEffect: 'internal',
  access: ALL_ROLES,
  writes: [
    tableWrite(COWORKER_TABLES, 'ludy_kernel', 'member_coworker_thread', [
      'archived_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<CoworkerThreadView> => {
    const userId = requireUser(ctx);
    const row = await ctx.trx
      .updateTable('ludy_kernel.member_coworker_thread')
      .set({
        archived_at: sql<Date>`COALESCE(archived_at, pg_catalog.now())`,
        updated_at: sql<Date>`pg_catalog.now()`,
      })
      .where('org_id', '=', ctx.orgId)
      .where('member_user_id', '=', userId)
      .where('id', '=', input.threadId)
      .returning(THREAD_SELECT_COLUMNS)
      .executeTakeFirst();
    if (!row) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy cuộc trò chuyện này');
    }
    ctx.audit({
      thread_id: row.id,
      coworker_key: row.coworker_key,
      archived: true,
    });
    return toThreadView(row);
  },
});

export const coworkerThreadCacheEvents = defineCommand({
  name: 'kernel.coworker.thread.cache_events',
  input: z.strictObject({
    threadId: zId,
    mode: z.enum(['replace', 'append', 'invalidate']),
    events: z.array(zCoworkerCachedEvent).max(COWORKER_THREAD_CACHED_EVENTS_MAX_COUNT).default([]),
    requireInitialized: z.boolean().optional(),
    expectedCachedEventsAt: z.iso.datetime({ offset: true }).nullable().optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: ALL_ROLES,
  writes: [
    tableWrite(COWORKER_TABLES, 'ludy_kernel', 'member_coworker_thread', [
      'cached_events',
      'cached_events_at',
    ]),
  ],
  handler: async (ctx, input): Promise<{ saved: boolean; eventCount: number }> => {
    const userId = requireUser(ctx);
    await requireVyUse(ctx);
    const current = await ctx.trx
      .selectFrom('ludy_kernel.member_coworker_thread')
      .select(['id', 'coworker_key', 'cached_events', 'cached_events_at'])
      .where('org_id', '=', ctx.orgId)
      .where('member_user_id', '=', userId)
      .where('id', '=', input.threadId)
      .forUpdate()
      .executeTakeFirst();
    if (!current) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy cuộc trò chuyện này');
    }

    if (input.mode === 'invalidate') {
      await ctx.trx
        .updateTable('ludy_kernel.member_coworker_thread')
        .set({
          cached_events: '[]',
          cached_events_at: null,
        })
        .where('org_id', '=', ctx.orgId)
        .where('member_user_id', '=', userId)
        .where('id', '=', input.threadId)
        .execute();
      ctx.audit({
        thread_id: current.id,
        coworker_key: current.coworker_key,
        mode: input.mode,
        event_count: 0,
      });
      return { saved: true, eventCount: 0 };
    }

    const existingEvents = parseStoredCachedEvents(current.cached_events);
    if (input.expectedCachedEventsAt !== undefined) {
      const currentAtIso = current.cached_events_at ? current.cached_events_at.toISOString() : null;
      if (currentAtIso !== input.expectedCachedEventsAt) {
        return { saved: false, eventCount: existingEvents.length };
      }
    }
    if (input.mode === 'append' && input.requireInitialized === true && current.cached_events_at === null) {
      return { saved: false, eventCount: existingEvents.length };
    }

    const combined =
      input.mode === 'append'
        ? mergeCachedEvents(existingEvents, input.events)
        : input.events;
    const bounded = trimCachedEventsToBudget(combined);

    await ctx.trx
      .updateTable('ludy_kernel.member_coworker_thread')
      .set({
        cached_events: bounded.serialized,
        cached_events_at: sql<Date>`pg_catalog.date_trunc('millisecond', pg_catalog.clock_timestamp())`,
      })
      .where('org_id', '=', ctx.orgId)
      .where('member_user_id', '=', userId)
      .where('id', '=', input.threadId)
      .execute();

    // Privacy invariant: audit ONLY IDs and counts, never cached event text or payloads.
    ctx.audit({
      thread_id: current.id,
      coworker_key: current.coworker_key,
      mode: input.mode,
      event_count: bounded.events.length,
    });
    return { saved: true, eventCount: bounded.events.length };
  },
});

export const coworkerKillSwitchCheck = defineQuery({
  name: 'kernel.coworker.kill_switch.check',
  input: z.object({
    agentTargets: z.array(zBoundedExternalId).max(4).optional(),
  }),
  access: ALL_ROLES,
  handler: async (ctx, input): Promise<{ stopped: boolean }> => {
    const userId = requireUser(ctx);
    const stopped = await isCoworkerKillSwitchEngaged(ctx, userId, input.agentTargets ?? []);
    return { stopped };
  },
});

const buildCoworkerChatPreflight = (billingSnapshot?: BillingSnapshotPort) =>
  defineQuery({
    name: 'kernel.coworker.chat.preflight',
    input: z.object({
      coworkerKey: zCoworkerKey,
      threadId: zId.optional(),
      taskId: zId.optional(),
      proposalId: zId.optional(),
      channelId: zId.optional(),
      mode: z.enum(['create_thread', 'send_message', 'list_events', 'interrupt']),
      requireConfigured: z.boolean(),
    }),
    access: ALL_ROLES,
    handler: async (ctx, input): Promise<CoworkerChatPreflightResult> => {
      const userId = requireUser(ctx);
      await requireVyUse(ctx);
      const commercialBudget =
        input.mode === 'create_thread' || input.mode === 'send_message'
          ? extractCommercialAiBudget(await resolveBillingSnapshotSafe(billingSnapshot, ctx.orgId))
          : null;

      const entitlementRow = await ctx.trx
      .selectFrom('ludy_kernel.org_coworker_entitlement')
      .select(['id', 'coworker_key', 'status', 'billing_entitled', 'external_agent_id', 'external_grant_id', 'external_grant_mode', 'updated_at', 'updated_by'])
      .where('org_id', '=', ctx.orgId)
      .where('coworker_key', '=', input.coworkerKey)
      .executeTakeFirst();

    let threadRow: {
      id: string;
      coworker_key: string;
      external_agent_id: string;
      external_session_id: string;
      title: string | null;
      archived_at: Date | null;
      pinned_at: Date | null;
      task_id: string | null;
      proposal_id: string | null;
      channel_id: string | null;
      created_at: Date;
      updated_at: Date;
      cached_events?: unknown;
      cached_events_at?: Date | null;
    } | undefined;

    if (input.mode === 'create_thread') {
      if (input.taskId !== undefined && input.proposalId !== undefined) {
        throw new DomainError('INVALID', 422, 'Cuộc trò chuyện chỉ có thể gắn với một công việc hoặc một đề xuất');
      }
      if (input.taskId !== undefined) {
        const visibleTask = await ctx.trx
          .selectFrom('ludy_kernel.task')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', input.taskId)
          .executeTakeFirst();
        if (!visibleTask) {
          throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy công việc hoặc đề xuất liên kết');
        }
      }
      if (input.proposalId !== undefined) {
        const visibleProposal = await ctx.trx
          .selectFrom('ludy_kernel.proposal')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', input.proposalId)
          .executeTakeFirst();
        if (!visibleProposal) {
          throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy công việc hoặc đề xuất liên kết');
        }
      }
      if (input.channelId !== undefined) {
        const ownedChannel = await ctx.trx
          .selectFrom('ludy_kernel.member_vy_channel')
          .select(['id', 'archived_at'])
          .where('org_id', '=', ctx.orgId)
          .where('member_user_id', '=', userId)
          .where('id', '=', input.channelId)
          .executeTakeFirst();
        if (!ownedChannel || ownedChannel.archived_at !== null) {
          throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy kênh công việc này');
        }
      }
    }

    if (input.threadId !== undefined) {
      const threadQuery = ctx.trx
        .selectFrom('ludy_kernel.member_coworker_thread')
        .where('org_id', '=', ctx.orgId)
        .where('member_user_id', '=', userId)
        .where('coworker_key', '=', input.coworkerKey)
        .where('id', '=', input.threadId);
      threadRow =
        input.mode === 'list_events'
          ? await threadQuery
              .select([...THREAD_SELECT_COLUMNS, 'cached_events', 'cached_events_at'])
              .executeTakeFirst()
          : await threadQuery.select(THREAD_SELECT_COLUMNS).executeTakeFirst();
      if (!threadRow) {
        throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy cuộc trò chuyện này');
      }
      if (input.mode === 'send_message' && threadRow.archived_at !== null) {
        throw new DomainError('THREAD_ARCHIVED', 409, 'Cuộc trò chuyện này đã được lưu trữ');
      }
    }

    const killSwitchTargets = collectKillSwitchTargets(entitlementRow, threadRow);

    if (input.mode === 'create_thread' || input.mode === 'send_message' || input.mode === 'list_events') {
      if (await isCoworkerKillSwitchEngaged(ctx, userId, killSwitchTargets)) {
        throw new DomainError('KILL_SWITCH_ON', 403, 'Tính năng đồng nghiệp AI đang tạm dừng theo công tắc khẩn cấp');
      }
    }

    if (input.mode === 'create_thread' || input.mode === 'send_message') {
      if (await isCoworkerBudgetExhausted(ctx, killSwitchTargets, commercialBudget)) {
        throw new DomainError(
          'AI_BUDGET_EXHAUSTED',
          422,
          'Vy đang tạm dừng hoặc đã hết ngân sách tháng này; sổ sách và mọi việc không cần AI vẫn chạy bình thường',
        );
      }
    }

    if (input.requireConfigured) {
      if (!entitlementRow || !entitlementRow.external_agent_id || !entitlementRow.external_grant_id) {
        throw new DomainError('COWORKER_NOT_ACTIVE', 403, 'Đồng nghiệp AI này chưa được kích hoạt cho tổ chức');
      }
      if (input.mode !== 'interrupt' && (entitlementRow.status !== 'active' || !entitlementRow.billing_entitled)) {
        throw new DomainError('COWORKER_NOT_ACTIVE', 403, 'Đồng nghiệp AI này hiện đang bị tắt hoặc tạm ngưng');
      }
      if (input.mode === 'interrupt' && entitlementRow.status === 'suspended') {
        throw new DomainError('COWORKER_NOT_ACTIVE', 403, 'Đồng nghiệp AI này hiện đang bị tạm ngưng');
      }
    }

    return {
      entitlement: entitlementRow ? toEntitlementView(entitlementRow) : null,
      thread: threadRow ? toThreadView(threadRow) : null,
      killSwitchTargets,
      ...(input.mode === 'list_events' && threadRow
        ? {
            cachedEvents: parseStoredCachedEvents(threadRow.cached_events),
            cachedEventsAt: threadRow.cached_events_at ? threadRow.cached_events_at.toISOString() : null,
          }
        : {}),
    };
  },
  });
export const coworkerChatPreflight = buildCoworkerChatPreflight();

// Re-reads the org's coworker row right before the worker issues a gateway DELETE (L1, #7295, #7289), so an org whose admin re-enabled the row
// (or changed its agent id) after the due list was taken does not lose its live agent while the row stays active. Offboarding orgs remain due.
export const coworkerProvisionRemovalDue = defineQuery({
  name: 'kernel.coworker.provision.removal_due',
  input: z.strictObject({
    coworkerKey: zCoworkerKey.default('gm'),
    externalAgentId: zBoundedExternalId.nullable().optional(),
  }),
  access: 'system',
  handler: async (ctx, input): Promise<{ due: boolean }> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới thực hiện được việc này');
    }
    const targetAgentId = input.externalAgentId ?? null;
    let query = ctx.trx
      .selectFrom('ludy_kernel.org_coworker_entitlement as e')
      .innerJoin('ludy_kernel.tenant as t', 't.org_id', 'e.org_id')
      .select('e.id')
      .where('e.org_id', '=', ctx.orgId)
      .where('e.coworker_key', '=', input.coworkerKey)
      .where('t.status', 'in', ['active', 'offboarding']);
    if (targetAgentId !== null) {
      query = query
        .where('e.external_agent_id', '=', targetAgentId)
        .where((eb) => eb.or([eb('e.status', '=', 'disabled'), eb('t.status', '=', 'offboarding')]));
    } else {
      query = query
        .where('e.external_agent_id', 'is', null)
        .where('e.removal_pending', '=', true)
        .where((eb) => eb.or([eb('e.status', '=', 'disabled'), eb('t.status', '=', 'offboarding')]));
    }
    const row = await query.executeTakeFirst();
    return { due: row !== undefined };
  },
});

// Re-reads an active grantless row right before reconcile_grant issues a gateway POST (#7289), so a role disabled by an admin after the due list was read never gets re-created.
export const coworkerProvisionReconcileDue = defineQuery({
  name: 'kernel.coworker.provision.reconcile_due',
  input: z.strictObject({
    coworkerKey: zCoworkerKey.default('gm'),
    externalAgentId: zBoundedExternalId,
  }),
  access: 'system',
  handler: async (ctx, input): Promise<{ due: boolean }> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới thực hiện được việc này');
    }
    const row = await ctx.trx
      .selectFrom('ludy_kernel.org_coworker_entitlement as e')
      .innerJoin('ludy_kernel.tenant as t', 't.org_id', 'e.org_id')
      .select('e.id')
      .where('e.org_id', '=', ctx.orgId)
      .where('e.coworker_key', '=', input.coworkerKey)
      .where('e.status', '=', 'active')
      .where('e.external_agent_id', '=', input.externalAgentId)
      .where('e.external_grant_id', 'is', null)
      .where('t.status', '=', 'active')
      .executeTakeFirst();
    return { due: row !== undefined };
  },
});

export const coworkerAttachmentCreate = defineCommand({
  name: 'kernel.coworker.attachment.create',
  input: z.strictObject({
    threadId: zId,
    storageKey: z.string().regex(COWORKER_STORAGE_KEY_RE, 'invalid coworker attachment storageKey'),
    generation: z.string().trim().min(1).max(1080),
    sha256: z.string().regex(SHA256_RE, 'invalid sha256'),
    filename: z.string().trim().min(1).max(255),
    contentType: z.string().trim().min(1).max(128),
    sizeBytes: z.number().int().min(1).max(COWORKER_ATTACHMENT_MAX_BYTES),
    extractionKind: z.string().trim().min(1).max(64).nullable(),
    extractionStatus: zCoworkerAttachmentExtractionStatus,
    extractedText: z
      .string()
      .refine((v) => Buffer.byteLength(v, 'utf8') <= COWORKER_ATTACHMENT_MAX_EXTRACTED_BYTES, 'extractedText exceeds byte cap')
      .nullable(),
    extractedMeta: z.record(z.string(), z.unknown()).default({}),
    storageReservationId: zId.optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: ALL_ROLES,
  writes: [
    tableWrite(COWORKER_TABLES, 'ludy_kernel', 'member_coworker_attachment', [
      'org_id',
      'thread_id',
      'member_user_id',
      'coworker_key',
      'storage_key',
      'generation',
      'sha256',
      'filename',
      'content_type',
      'size_bytes',
      'extraction_kind',
      'extraction_status',
      'extracted_text',
      'extracted_meta',
      'expires_at',
    ]),
  ],
  handler: async (ctx, input): Promise<CoworkerAttachmentView> => {
    const userId = requireUser(ctx);
    await requireVyUse(ctx);
    const expectedKey = `coworker/${ctx.orgId}/${input.sha256}`;
    if (input.storageKey !== expectedKey) {
      throw new DomainError('INVALID', 422, 'Khóa lưu trữ tệp đính kèm không khớp với tổ chức hoặc mã băm');
    }

    // Lock parent thread row first to prevent deadlocks and atomically serialize per-thread pending count checks.
    const thread = await ctx.trx
      .selectFrom('ludy_kernel.member_coworker_thread')
      .select(['id', 'archived_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.threadId)
      .where('member_user_id', '=', userId)
      .where('coworker_key', '=', 'gm')
      .forUpdate()
      .executeTakeFirst();
    if (!thread) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy cuộc trò chuyện này');
    }
    if (thread.archived_at !== null) {
      throw new DomainError('THREAD_ARCHIVED', 409, 'Cuộc trò chuyện này đã được lưu trữ');
    }

    const { rows: pendingRows } = await sql<{ count: string }>`
      SELECT pg_catalog.count(*)::text AS count
      FROM ludy_kernel.member_coworker_attachment
      WHERE org_id = ${ctx.orgId}::uuid
        AND thread_id = ${input.threadId}::uuid
        AND member_user_id = ${userId}::uuid
        AND attached_message_id IS NULL
        AND extraction_status <> 'failed'
        AND deleted_at IS NULL
        AND expires_at > pg_catalog.now()`.execute(ctx.trx);
    if (Number(pendingRows[0]?.count ?? 0) >= COWORKER_ATTACHMENT_MAX_PENDING_PER_THREAD) {
      throw new DomainError(
        'ATTACHMENT_LIMIT_EXCEEDED',
        422,
        `Mỗi cuộc trò chuyện chỉ giữ tối đa ${COWORKER_ATTACHMENT_MAX_PENDING_PER_THREAD} tệp đính kèm chờ gửi`,
      );
    }

    const { rows: dailyRows } = await sql<{ count: string }>`
      SELECT pg_catalog.count(*)::text AS count
      FROM ludy_kernel.member_coworker_attachment
      WHERE org_id = ${ctx.orgId}::uuid
        AND member_user_id = ${userId}::uuid
        AND created_at > pg_catalog.now() - interval '24 hours'`.execute(ctx.trx);
    if (Number(dailyRows[0]?.count ?? 0) >= COWORKER_ATTACHMENT_MAX_PER_MEMBER_24H) {
      throw new DomainError(
        'ATTACHMENT_LIMIT_EXCEEDED',
        422,
        `Bạn đã đạt giới hạn tải lên ${COWORKER_ATTACHMENT_MAX_PER_MEMBER_24H} tệp đính kèm trong 24 giờ qua`,
      );
    }

    const sanitizedFilename = plainLine(input.filename, 120) || 'attachment';
    const row = await ctx.trx
      .insertInto('ludy_kernel.member_coworker_attachment')
      .values({
        org_id: ctx.orgId,
        thread_id: input.threadId,
        member_user_id: userId,
        coworker_key: 'gm',
        storage_key: input.storageKey,
        generation: input.generation,
        sha256: input.sha256,
        filename: sanitizedFilename,
        content_type: input.contentType,
        size_bytes: String(input.sizeBytes),
        extraction_kind: input.extractionKind,
        extraction_status: input.extractionStatus,
        extracted_text: input.extractedText,
        extracted_meta: JSON.stringify(input.extractedMeta),
        expires_at: sql<Date>`pg_catalog.now() + (${COWORKER_ATTACHMENT_RETENTION_DAYS}::int * interval '1 day')`,
      })
      .returning([
        'id',
        'thread_id',
        'filename',
        'content_type',
        'size_bytes',
        'sha256',
        'extraction_kind',
        'extraction_status',
        'extracted_text',
        'extracted_meta',
        'attached_message_id',
        'expires_at',
        'created_at',
      ])
      .executeTakeFirstOrThrow();

    if (input.storageReservationId !== undefined) {
      await ctx.run('kernel.file.upload.release_reservation', {
        reservationId: input.storageReservationId.toLowerCase(),
        sizeBytes: Number(row.size_bytes),
      });
    }

    // Privacy invariant: never log filename, extracted_text, or file bytes in audit_event or outbox.
    if (row.extraction_status === 'pending') {
      ctx.emit('kernel.coworker.attachment.extract_queued', {
        attachmentId: row.id,
        threadId: row.thread_id,
      });
    }
    ctx.audit({
      attachmentId: row.id,
      threadId: row.thread_id,
      contentType: row.content_type,
      sizeBytes: Number(row.size_bytes),
      sha256: row.sha256,
      extractionStatus: row.extraction_status,
    });
    return toAttachmentView(row);
  },
});

export const coworkerAttachmentLink = defineCommand({
  name: 'kernel.coworker.attachment.link',
  input: z.strictObject({
    threadId: zId,
    attachmentIds: z.array(zId).min(1).max(COWORKER_ATTACHMENT_MAX_PER_TURN),
    messageId: zBoundedExternalId,
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: ALL_ROLES,
  writes: [
    tableWrite(COWORKER_TABLES, 'ludy_kernel', 'member_coworker_attachment', ['attached_message_id']),
  ],
  handler: async (ctx, input): Promise<{ linkedCount: number }> => {
    const userId = requireUser(ctx);
    await requireVyUse(ctx);
    const thread = await ctx.trx
      .selectFrom('ludy_kernel.member_coworker_thread')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.threadId)
      .where('member_user_id', '=', userId)
      .where('coworker_key', '=', 'gm')
      .forUpdate()
      .executeTakeFirst();
    if (!thread) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy cuộc trò chuyện này');
    }

    const uniqueIds = [...new Set(input.attachmentIds)];
    const updated = await ctx.trx
      .updateTable('ludy_kernel.member_coworker_attachment')
      .set({ attached_message_id: input.messageId })
      .where('org_id', '=', ctx.orgId)
      .where('thread_id', '=', input.threadId)
      .where('member_user_id', '=', userId)
      .where('id', 'in', uniqueIds)
      .where('deleted_at', 'is', null)
      .where('attached_message_id', 'is', null)
      .where('expires_at', '>', sql<Date>`pg_catalog.now()`)
      .returning(['id', 'content_type', 'size_bytes', 'sha256', 'extraction_status'])
      .execute();

    ctx.audit({
      threadId: input.threadId,
      attachmentIds: updated.map((r) => r.id),
      linkedCount: updated.length,
    });
    return { linkedCount: updated.length };
  },
});

export const coworkerAttachmentDelete = defineCommand({
  name: 'kernel.coworker.attachment.delete',
  input: z.strictObject({
    threadId: zId,
    attachmentId: zId,
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: ALL_ROLES,
  writes: [
    tableWrite(COWORKER_TABLES, 'ludy_kernel', 'member_coworker_attachment', ['deleted_at']),
  ],
  handler: async (ctx, input): Promise<{ deleted: true }> => {
    const userId = requireUser(ctx);
    await requireVyUse(ctx);
    const thread = await ctx.trx
      .selectFrom('ludy_kernel.member_coworker_thread')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.threadId)
      .where('member_user_id', '=', userId)
      .where('coworker_key', '=', 'gm')
      .forUpdate()
      .executeTakeFirst();
    if (!thread) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy cuộc trò chuyện này');
    }

    const row = await ctx.trx
      .updateTable('ludy_kernel.member_coworker_attachment')
      .set({ deleted_at: sql<Date>`pg_catalog.now()` })
      .where('org_id', '=', ctx.orgId)
      .where('thread_id', '=', input.threadId)
      .where('member_user_id', '=', userId)
      .where('id', '=', input.attachmentId)
      .where('deleted_at', 'is', null)
      .returning(['id', 'thread_id', 'content_type', 'size_bytes', 'sha256', 'extraction_status'])
      .executeTakeFirst();
    if (!row) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm này');
    }

    ctx.audit({
      attachmentId: row.id,
      threadId: row.thread_id,
      contentType: row.content_type,
      sizeBytes: Number(row.size_bytes),
      sha256: row.sha256,
      extractionStatus: row.extraction_status,
    });
    return { deleted: true };
  },
});

export const coworkerAttachmentExtractComplete = defineCommand({
  name: 'kernel.coworker.attachment.extract_complete',
  input: z.strictObject({
    attachmentId: zId,
    extractionStatus: z.enum(['ready', 'image_no_text', 'failed']),
    extractedText: z
      .string()
      .refine((v) => Buffer.byteLength(v, 'utf8') <= COWORKER_ATTACHMENT_MAX_EXTRACTED_BYTES, 'extractedText exceeds byte cap')
      .nullable(),
    extractedMeta: z.record(z.string(), z.unknown()).default({}),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  writes: [
    tableWrite(COWORKER_TABLES, 'ludy_kernel', 'member_coworker_attachment', [
      'extraction_status',
      'extracted_text',
      'extracted_meta',
    ]),
  ],
  handler: async (ctx, input): Promise<{ completed: boolean }> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới thực hiện được việc này');
    }
    const { rows } = await sql<{ ok: boolean }>`
      SELECT ludy_kernel.coworker_attachment_complete_extraction(
        ${ctx.orgId}::uuid,
        ${input.attachmentId}::uuid,
        ${input.extractionStatus}::text,
        ${input.extractedText}::text,
        ${JSON.stringify(input.extractedMeta)}::jsonb
      ) AS ok
    `.execute(ctx.trx);
    const completed = rows[0]?.ok === true;
    ctx.audit({
      attachmentId: input.attachmentId,
      extractionStatus: input.extractionStatus,
      completed,
    });
    return { completed };
  },
});

export const coworkerAttachmentList = defineQuery({
  name: 'kernel.coworker.attachment.list',
  input: z.strictObject({
    threadId: zId,
  }),
  access: ALL_ROLES,
  handler: async (ctx, input): Promise<{ attachments: CoworkerAttachmentView[] }> => {
    const userId = requireUser(ctx);
    await requireVyUse(ctx);
    const thread = await ctx.trx
      .selectFrom('ludy_kernel.member_coworker_thread')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.threadId)
      .where('member_user_id', '=', userId)
      .where('coworker_key', '=', 'gm')
      .executeTakeFirst();
    if (!thread) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy cuộc trò chuyện này');
    }

    const rows = await ctx.trx
      .selectFrom('ludy_kernel.member_coworker_attachment')
      .select([
        'id',
        'thread_id',
        'filename',
        'content_type',
        'size_bytes',
        'sha256',
        'extraction_kind',
        'extraction_status',
        'extracted_text',
        'extracted_meta',
        'attached_message_id',
        'expires_at',
        'created_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('thread_id', '=', input.threadId)
      .where('member_user_id', '=', userId)
      .where('deleted_at', 'is', null)
      .where('expires_at', '>', sql<Date>`pg_catalog.now()`)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .limit(COWORKER_ATTACHMENT_LIST_LIMIT)
      .execute();

    return { attachments: rows.map(toAttachmentView) };
  },
});

export const coworkerAttachmentGet = defineQuery({
  name: 'kernel.coworker.attachment.get',
  input: z.strictObject({
    threadId: zId,
    attachmentId: zId,
  }),
  access: ALL_ROLES,
  handler: async (ctx, input): Promise<CoworkerAttachmentView> => {
    const userId = requireUser(ctx);
    await requireVyUse(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_kernel.member_coworker_attachment')
      .select([
        'id',
        'thread_id',
        'filename',
        'content_type',
        'size_bytes',
        'sha256',
        'extraction_kind',
        'extraction_status',
        'extracted_text',
        'extracted_meta',
        'attached_message_id',
        'expires_at',
        'created_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('thread_id', '=', input.threadId)
      .where('member_user_id', '=', userId)
      .where('coworker_key', '=', 'gm')
      .where('id', '=', input.attachmentId)
      .where('deleted_at', 'is', null)
      .where('expires_at', '>', sql<Date>`pg_catalog.now()`)
      .executeTakeFirst();
    if (!row) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm này');
    }
    return toAttachmentView(row);
  },
});

export const coworkerAttachmentResolveForTurn = defineQuery({
  name: 'kernel.coworker.attachment.resolve_for_turn',
  input: z.strictObject({
    threadId: zId,
    attachmentIds: z.array(zId).min(1).max(COWORKER_ATTACHMENT_MAX_PER_TURN),
  }),
  access: ALL_ROLES,
  handler: async (ctx, input): Promise<{ attachments: CoworkerAttachmentForTurn[] }> => {
    const userId = requireUser(ctx);
    await requireVyUse(ctx);
    const uniqueIds = [...new Set(input.attachmentIds)];
    const rows = await ctx.trx
      .selectFrom('ludy_kernel.member_coworker_attachment')
      .select([
        'id',
        'thread_id',
        'filename',
        'content_type',
        'size_bytes',
        'sha256',
        'extraction_kind',
        'extraction_status',
        'extracted_text',
        'extracted_meta',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('thread_id', '=', input.threadId)
      .where('member_user_id', '=', userId)
      .where('coworker_key', '=', 'gm')
      .where('id', 'in', uniqueIds)
      .where('deleted_at', 'is', null)
      .where('expires_at', '>', sql<Date>`pg_catalog.now()`)
      .execute();

    if (rows.length !== uniqueIds.length) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy một hoặc nhiều tệp đính kèm');
    }
    if (rows.some((r) => r.extraction_status === 'pending')) {
      throw new DomainError('ATTACHMENT_EXTRACTING', 409, 'Tệp đính kèm đang được trích xuất, hãy thử lại sau giây lát');
    }
    if (rows.some((r) => r.extraction_status === 'failed')) {
      throw new DomainError('ATTACHMENT_INVALID', 422, 'Không đọc được nội dung tệp đính kèm; hãy xóa và tải lên tệp khác');
    }
    const byId = new Map(rows.map((r) => [r.id, r]));
    return {
      attachments: uniqueIds.map((id) => {
        const row = byId.get(id)!;
        return {
          id: row.id,
          threadId: row.thread_id,
          filename: row.filename,
          contentType: row.content_type,
          sizeBytes: Number(row.size_bytes),
          sha256: row.sha256,
          extractionStatus: row.extraction_status,
          extractionKind: row.extraction_kind,
          extractedText: row.extracted_text,
          extractedMeta: asMetaRecord(row.extracted_meta),
        };
      }),
    };
  },
});

export const coworkerAttachmentGetForDispatch = defineQuery({
  name: 'kernel.coworker.attachment.get_for_dispatch',
  input: z.strictObject({
    threadId: zId,
    attachmentId: zId,
  }),
  access: ALL_ROLES,
  handler: async (ctx, input): Promise<CoworkerAttachmentForDispatch> => {
    const userId = requireUser(ctx);
    await requireVyUse(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_kernel.member_coworker_attachment')
      .select([
        'id',
        'thread_id',
        'filename',
        'content_type',
        'size_bytes',
        'sha256',
        'storage_key',
        'generation',
        'extraction_kind',
        'extraction_status',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('thread_id', '=', input.threadId)
      .where('member_user_id', '=', userId)
      .where('coworker_key', '=', 'gm')
      .where('id', '=', input.attachmentId)
      .where('deleted_at', 'is', null)
      .where('expires_at', '>', sql<Date>`pg_catalog.now()`)
      .executeTakeFirst();

    if (!row) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm này');
    }
    return {
      id: row.id,
      threadId: row.thread_id,
      filename: row.filename,
      contentType: row.content_type,
      sizeBytes: Number(row.size_bytes),
      sha256: row.sha256,
      storageKey: row.storage_key,
      generation: row.generation,
      extractionStatus: row.extraction_status,
      extractionKind: row.extraction_kind,
    };
  },
});

export function buildCoworkerChatCommands(options?: {
  billingSnapshot?: CoworkerBillingSnapshotPort | undefined;
  billingCommercial?: boolean | undefined;
}) {
  return [
    buildCoworkerEntitlementSet(options),
    coworkerEntitlementReconcile,
    coworkerProvisionRecord,
    coworkerProvisionNotify,
    coworkerThreadCreate,
    coworkerThreadUpdate,
    coworkerThreadArchive,
    coworkerThreadCacheEvents,
    coworkerAttachmentCreate,
    coworkerAttachmentLink,
    coworkerAttachmentDelete,
    coworkerAttachmentExtractComplete,
  ] as const;
}

export const coworkerChatCommands = buildCoworkerChatCommands();

// Read-only system pre-check for the billing coworker reconciliation sweep (#12738 Slice 1D) so unchanged orgs
// skip kernel.coworker.entitlement.reconcile and avoid writing no-op rows to the hot audit_event table.
export const coworkerEntitlementReconcileState = defineQuery({
  name: 'kernel.coworker.entitlement.reconcile_state',
  input: z.object({}),
  access: 'system',
  handler: async (
    ctx,
  ): Promise<{
    rows: Array<{
      coworkerKey: CoworkerKey;
      status: CoworkerEntitlementStatus;
      billingEntitled: boolean;
      billingDisabled: boolean;
      hasExternalAgent: boolean;
      removalPending: boolean;
    }>;
  }> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới thực hiện được việc này');
    }
    const rows = await ctx.trx
      .selectFrom('ludy_kernel.org_coworker_entitlement')
      .select(['coworker_key', 'status', 'billing_entitled', 'billing_disabled', 'external_agent_id', 'removal_pending'])
      .where('org_id', '=', ctx.orgId)
      .execute();
    return {
      rows: rows.map((row) => ({
        coworkerKey: row.coworker_key as CoworkerKey,
        status: row.status as CoworkerEntitlementStatus,
        billingEntitled: row.billing_entitled,
        billingDisabled: row.billing_disabled,
        hasExternalAgent: row.external_agent_id !== null,
        removalPending: row.removal_pending,
      })),
    };
  },
});

export function buildCoworkerChatQueries(options?: { billingSnapshot?: BillingSnapshotPort | undefined }) {
  return [
    coworkerEntitlementList,
    coworkerReadinessList,
    coworkerMcpStatus,
    coworkerEntitlementManageCheck,
    coworkerEntitlementReconcileState,
    coworkerProvisionRemovalDue,
    coworkerProvisionReconcileDue,
    coworkerThreadList,
    coworkerThreadGet,
    coworkerKillSwitchCheck,
    coworkerAttachmentList,
    coworkerAttachmentGet,
    coworkerAttachmentResolveForTurn,
    coworkerAttachmentGetForDispatch,
    buildCoworkerChatPreflight(options?.billingSnapshot),
  ] as const;
}

export const coworkerChatQueries = buildCoworkerChatQueries();
