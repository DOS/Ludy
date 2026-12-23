// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic Inbox smart routing, team auto-assignment rules, and workload bottleneck digest (#12124, Wave D4).
// Auto-assignment is OFF by default for zero-setup 1-person OPCs. All inbound routing is 100% deterministic (0 model calls).
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  CONVERSATION_ROUTING_RULES_MAX,
  WORKLOAD_DIGEST_DAYS_DEFAULT,
  zConversationAutoAssign,
  zConversationRoutingRuleCreate,
  zConversationRoutingRuleDelete,
  zConversationRoutingRuleReorder,
  zConversationRoutingRuleUpdate,
  zConversationRoutingSettings,
  zConversationWorkloadDigestInput,
  type ConversationAutoAssigned,
  type ConversationKind,
  type ConversationRoutingAssignMode,
  type ConversationRoutingFallbackMode,
  type ConversationRoutingProvider,
  type ConversationRoutingRuleList,
  type ConversationRoutingRuleView,
  type ConversationRoutingSettings,
  type ConversationWorkloadDigest,
} from '@ludy/kernel-contract';
import { defineCommand, defineQuery, DomainError, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { acquireAdvisoryXactLock, advisoryLockKey } from './advisory-lock.ts';
import { memberProfiles } from './profiles.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const ADMINS: readonly MemberRole[] = ['owner', 'admin'];
const FALLBACK_CURSOR_KEY = 'fallback:default';
const WORKLOAD_LATENCY_SCAN_LIMIT = 2_000;

const requireUser = (ctx: Pick<CommandContext, 'actor'>): string => {
  if (ctx.actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  }
  return ctx.actor.userId;
};

export interface RoutingRuleCandidate {
  readonly id: string;
  readonly priority: number;
  readonly enabled: boolean;
  readonly channelProvider: ConversationRoutingProvider | null;
  readonly channelConnectionId: string | null;
  readonly conversationKind: ConversationKind | null;
  readonly keywordTags: readonly string[];
  readonly assignMode: ConversationRoutingAssignMode;
  readonly assigneeUserId: string | null;
  readonly poolUserIds: readonly string[];
}

export interface RoutingMatchTarget {
  readonly channelProvider: string;
  readonly channelConnectionId: string;
  readonly conversationKind: ConversationKind;
  readonly inboundText: string;
}

/** Normalizes text for deterministic Vietnamese diacritic-insensitive keyword matching (no regex, no ReDoS). */
export function normalizeRoutingText(value: string): string {
  return value
    .slice(0, 10_000)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/đ/g, 'd')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Deterministic first-match routing rule evaluator (rules must be pre-ordered by priority ASC, created_at ASC, id ASC). */
export function matchRoutingRule(
  rules: readonly RoutingRuleCandidate[],
  target: RoutingMatchTarget,
): RoutingRuleCandidate | null {
  const textNorm = normalizeRoutingText(target.inboundText);
  for (const rule of rules) {
    if (!rule.enabled) continue;
    if (rule.channelProvider !== null && rule.channelProvider !== target.channelProvider) continue;
    if (rule.channelConnectionId !== null && rule.channelConnectionId !== target.channelConnectionId) continue;
    if (rule.conversationKind !== null && rule.conversationKind !== target.conversationKind) continue;
    if (rule.keywordTags.length > 0) {
      if (textNorm.length === 0) continue;
      let matchedKeyword = false;
      for (const kw of rule.keywordTags) {
        const kwNorm = normalizeRoutingText(kw);
        if (kwNorm.length > 0 && textNorm.includes(kwNorm)) {
          matchedKeyword = true;
          break;
        }
      }
      if (!matchedKeyword) continue;
    }
    return rule;
  }
  return null;
}

/** Picks the next member in deterministic lexicographical UUID order after `lastUserId`, wrapping around cleanly. */
export function pickNextRoundRobin(eligibleUserIds: readonly string[], lastUserId: string | null): string | null {
  const unique = [...new Set(eligibleUserIds)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (unique.length === 0) return null;
  if (lastUserId === null) return unique[0] ?? null;
  for (const id of unique) {
    if (id > lastUserId) return id;
  }
  return unique[0] ?? null;
}

function medianInteger(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return Math.round(sorted[mid]!);
  return Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

interface RoutingRuleRow {
  id: string;
  name: string;
  priority: number;
  enabled: boolean;
  channel_provider: ConversationRoutingProvider | null;
  channel_connection_id: string | null;
  conversation_kind: ConversationKind | null;
  keyword_tags: string[];
  assign_mode: ConversationRoutingAssignMode;
  assignee_user_id: string | null;
  pool_user_ids: string[];
  created_at: Date;
  updated_at: Date;
}

function toRuleView(row: RoutingRuleRow): ConversationRoutingRuleView {
  return {
    id: row.id,
    name: row.name,
    priority: row.priority,
    enabled: row.enabled,
    channelProvider: row.channel_provider,
    channelConnectionId: row.channel_connection_id,
    conversationKind: row.conversation_kind,
    keywordTags: row.keyword_tags,
    assignMode: row.assign_mode,
    assigneeUserId: row.assignee_user_id,
    poolUserIds: row.pool_user_ids,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

async function readRoutingSettings(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
): Promise<ConversationRoutingSettings> {
  const row = await ctx.trx
    .selectFrom('ludy_kernel.conversation_setting')
    .select(['routing_enabled', 'routing_fallback_mode', 'overdue_reply_minutes'])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  if (!row) {
    return {
      routingEnabled: false,
      fallbackMode: 'unassigned',
      overdueReplyMinutes: null,
    };
  }
  return {
    routingEnabled: row.routing_enabled,
    fallbackMode: row.routing_fallback_mode as ConversationRoutingFallbackMode,
    overdueReplyMinutes: row.overdue_reply_minutes,
  };
}

async function listRoutingRuleRows(ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<RoutingRuleRow[]> {
  const rows = await ctx.trx
    .selectFrom('ludy_kernel.conversation_routing_rule')
    .select([
      'id',
      'name',
      'priority',
      'enabled',
      'channel_provider',
      'channel_connection_id',
      'conversation_kind',
      'keyword_tags',
      'assign_mode',
      'assignee_user_id',
      'pool_user_ids',
      'created_at',
      'updated_at',
    ])
    .where('org_id', '=', ctx.orgId)
    .orderBy('priority', 'asc')
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .execute();
  return rows as RoutingRuleRow[];
}

// Lists active, currently available non-viewer members who are allowed to handle the thread
// (exact parity with conversation_readers + mayAssign: owners/admins always eligible; members need
// both direct.read + direct.write for direct/email/lead and channel_access scope if restricted).
async function listEligibleRoutingMembers(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  conversationKind: ConversationKind,
  channelConnectionId: string,
): Promise<string[]> {
  const requiresDirect =
    conversationKind === 'direct' || conversationKind === 'email' || conversationKind === 'lead';
  const [members, availRows, directRoleRows, accessRows] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select(['user_id', 'role'])
      .where('org_id', '=', ctx.orgId)
      .where('role', 'in', ['owner', 'admin', 'member'])
      .execute(),
    ctx.trx
      .selectFrom('ludy_kernel.member_availability')
      .select(['user_id', 'status', 'until'])
      .where('org_id', '=', ctx.orgId)
      .execute(),
    requiresDirect
      ? ctx.trx
          .selectFrom('ludy_kernel.role_assignment as a')
          .innerJoin('ludy_kernel.role_permission as p', 'p.role_key', 'a.role_key')
          .select(['a.user_id', 'p.permission'])
          .where('a.org_id', '=', ctx.orgId)
          .where('a.legal_entity_id', 'is', null)
          .where('p.permission', 'in', ['kernel.conversation.direct.read', 'kernel.conversation.direct.write'])
          .execute()
      : Promise.resolve([]),
    ctx.trx
      .selectFrom('ludy_kernel.channel_access')
      .select(['user_id', 'channel_connection_id'])
      .where('org_id', '=', ctx.orgId)
      .execute(),
  ]);

  const availByUser = new Map(availRows.map((r) => [r.user_id, r]));
  const directPermsByUser = new Map<string, Set<string>>();
  for (const r of directRoleRows) {
    let set = directPermsByUser.get(r.user_id);
    if (!set) {
      set = new Set<string>();
      directPermsByUser.set(r.user_id, set);
    }
    set.add(r.permission);
  }
  const channelsByUser = new Map<string, Set<string>>();
  for (const r of accessRows) {
    let set = channelsByUser.get(r.user_id);
    if (!set) {
      set = new Set<string>();
      channelsByUser.set(r.user_id, set);
    }
    set.add(r.channel_connection_id);
  }

  const nowMs = ctx.now.getTime();
  const eligible: string[] = [];
  for (const m of members) {
    const avail = availByUser.get(m.user_id);
    const isAvailable =
      !avail || avail.status === 'available' || (avail.until !== null && avail.until.getTime() <= nowMs);
    if (!isAvailable) continue;
    if (m.role === 'owner' || m.role === 'admin') {
      eligible.push(m.user_id);
      continue;
    }
    if (requiresDirect) {
      const perms = directPermsByUser.get(m.user_id);
      if (!perms?.has('kernel.conversation.direct.read') || !perms.has('kernel.conversation.direct.write')) {
        continue;
      }
    }
    const allowedChannels = channelsByUser.get(m.user_id);
    if (allowedChannels && !allowedChannels.has(channelConnectionId)) continue;
    eligible.push(m.user_id);
  }
  return eligible.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

interface RoutingTxCache {
  settings?: ConversationRoutingSettings;
  candidates?: readonly RoutingRuleCandidate[];
  eligibleByScope: Map<string, readonly string[]>;
  orgLocked: boolean;
}

const routingTxCaches = new WeakMap<object, RoutingTxCache>();

function getRoutingTxCache(trx: object): RoutingTxCache {
  let cache = routingTxCaches.get(trx);
  if (!cache) {
    cache = { eligibleByScope: new Map(), orgLocked: false };
    routingTxCaches.set(trx, cache);
  }
  return cache;
}

function clearRoutingTxCache(trx: object): void {
  routingTxCaches.delete(trx);
}

/**
 * Acquires the single org-level routing advisory lock BEFORE any `conversation` row lock (`FOR UPDATE`)
 * when smart routing is enabled, enforcing a uniform lock order (`routing -> conversation -> cursor`)
 * across ingest batches, lead ingest, and admin auto-assign commands so concurrent transactions never deadlock.
 */
export async function lockOrgRoutingIfEnabled(
  ctx: Pick<CommandContext, 'trx' | 'orgId'>,
): Promise<boolean> {
  const cache = getRoutingTxCache(ctx.trx);
  const settings = cache.settings ?? (cache.settings = await readRoutingSettings(ctx));
  if (!settings.routingEnabled) return false;
  if (!cache.orgLocked) {
    await acquireAdvisoryXactLock(ctx.trx, advisoryLockKey('kernel.conversation.routing', ctx.orgId));
    cache.orgLocked = true;
  }
  return true;
}

async function advanceRoutingCursor(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  cursorKey: string,
  eligibleUserIds: readonly string[],
): Promise<string | null> {
  if (eligibleUserIds.length === 0) return null;
  const cache = getRoutingTxCache(ctx.trx);
  if (!cache.orgLocked) {
    await acquireAdvisoryXactLock(ctx.trx, advisoryLockKey('kernel.conversation.routing', ctx.orgId));
    cache.orgLocked = true;
  }
  const current = await ctx.trx
    .selectFrom('ludy_kernel.conversation_routing_cursor')
    .select(['last_user_id'])
    .where('org_id', '=', ctx.orgId)
    .where('key', '=', cursorKey)
    .forUpdate()
    .executeTakeFirst();
  const next = pickNextRoundRobin(eligibleUserIds, current?.last_user_id ?? null);
  if (next === null) return null;
  await ctx.trx
    .insertInto('ludy_kernel.conversation_routing_cursor')
    .values({
      org_id: ctx.orgId,
      key: cursorKey,
      last_user_id: next,
      updated_at: ctx.now,
    })
    .onConflict((oc) =>
      oc.columns(['org_id', 'key']).doUpdateSet({
        last_user_id: next,
        updated_at: ctx.now,
      }),
    )
    .execute();
  return next;
}

export interface AutoAssignInboundParams {
  readonly conversationId: string;
  readonly channelProvider: string;
  readonly channelConnectionId: string;
  readonly conversationKind: ConversationKind;
  readonly inboundText: string;
  readonly currentAssigneeUserId: string | null;
  readonly assignmentManual: boolean;
  readonly force?: boolean | undefined;
}

/**
 * Evaluates org routing settings & rules deterministically and assigns the conversation when eligible.
 * Fast-paths in a single indexed setting lookup (cached per ingest transaction) when auto-assignment is OFF
 * (default for 1-person OPCs) and skips member eligibility queries when no rule matches and fallback is unassigned.
 */
export async function autoAssignInboundConversation(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  params: AutoAssignInboundParams,
): Promise<ConversationAutoAssigned> {
  const cache = getRoutingTxCache(ctx.trx);
  const settings = cache.settings ?? (cache.settings = await readRoutingSettings(ctx));
  if (!settings.routingEnabled) {
    return {
      conversationId: params.conversationId,
      assigned: false,
      assigneeUserId: params.currentAssigneeUserId,
      matchedRuleId: null,
      strategy: 'none',
      skippedReason: 'disabled',
    };
  }
  if (!params.force && params.currentAssigneeUserId !== null) {
    return {
      conversationId: params.conversationId,
      assigned: false,
      assigneeUserId: params.currentAssigneeUserId,
      matchedRuleId: null,
      strategy: 'none',
      skippedReason: 'already_assigned',
    };
  }
  if (!params.force && params.assignmentManual) {
    return {
      conversationId: params.conversationId,
      assigned: false,
      assigneeUserId: params.currentAssigneeUserId,
      matchedRuleId: null,
      strategy: 'none',
      skippedReason: 'manual_override',
    };
  }

  let candidates = cache.candidates;
  if (!candidates) {
    const ruleRows = await ctx.trx
      .selectFrom('ludy_kernel.conversation_routing_rule')
      .select([
        'id',
        'priority',
        'enabled',
        'channel_provider',
        'channel_connection_id',
        'conversation_kind',
        'keyword_tags',
        'assign_mode',
        'assignee_user_id',
        'pool_user_ids',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('enabled', '=', true)
      .orderBy('priority', 'asc')
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute();

    candidates = ruleRows.map((r) => ({
      id: r.id,
      priority: r.priority,
      enabled: r.enabled,
      channelProvider: r.channel_provider as ConversationRoutingProvider | null,
      channelConnectionId: r.channel_connection_id,
      conversationKind: r.conversation_kind as ConversationKind | null,
      keywordTags: r.keyword_tags,
      assignMode: r.assign_mode as ConversationRoutingAssignMode,
      assigneeUserId: r.assignee_user_id,
      poolUserIds: r.pool_user_ids,
    }));
    cache.candidates = candidates;
  }

  const matched = matchRoutingRule(candidates, {
    channelProvider: params.channelProvider,
    channelConnectionId: params.channelConnectionId,
    conversationKind: params.conversationKind,
    inboundText: params.inboundText,
  });

  if (!matched && settings.fallbackMode !== 'round_robin') {
    return {
      conversationId: params.conversationId,
      assigned: false,
      assigneeUserId: params.currentAssigneeUserId,
      matchedRuleId: null,
      strategy: 'none',
      skippedReason: 'no_match',
    };
  }

  const scopeKey = `${params.conversationKind}:${params.channelConnectionId}`;
  let eligible = cache.eligibleByScope.get(scopeKey);
  if (!eligible) {
    eligible = await listEligibleRoutingMembers(ctx, params.conversationKind, params.channelConnectionId);
    cache.eligibleByScope.set(scopeKey, eligible);
  }
  const eligibleSet = new Set(eligible);

  let pickedUserId: string | null = null;
  let strategy: ConversationAutoAssigned['strategy'] = 'none';
  let matchedRuleId: string | null = matched ? matched.id : null;

  if (matched) {
    if (matched.assignMode === 'member') {
      if (matched.assigneeUserId && eligibleSet.has(matched.assigneeUserId)) {
        pickedUserId = matched.assigneeUserId;
        strategy = 'rule_member';
      }
    } else {
      const pool =
        matched.poolUserIds.length > 0
          ? eligible.filter((id) => matched.poolUserIds.includes(id))
          : eligible;
      if (pool.length > 0) {
        pickedUserId = await advanceRoutingCursor(ctx, `rule:${matched.id}`, pool);
        if (pickedUserId !== null) strategy = 'rule_round_robin';
      }
    }
  }

  if (pickedUserId === null && settings.fallbackMode === 'round_robin' && eligible.length > 0) {
    pickedUserId = await advanceRoutingCursor(ctx, FALLBACK_CURSOR_KEY, eligible);
    if (pickedUserId !== null) {
      strategy = 'fallback_round_robin';
      matchedRuleId = null;
    }
  }

  if (pickedUserId === null) {
    return {
      conversationId: params.conversationId,
      assigned: false,
      assigneeUserId: params.currentAssigneeUserId,
      matchedRuleId,
      strategy: 'none',
      skippedReason: 'no_eligible_member',
    };
  }

  let updateQuery = ctx.trx
    .updateTable('ludy_kernel.conversation')
    .set({
      assignee_user_id: pickedUserId,
      assignment_manual: false,
      updated_at: ctx.now,
    })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', params.conversationId);
  if (!params.force) {
    updateQuery = updateQuery.where('assignee_user_id', 'is', null).where('assignment_manual', '=', false);
  }
  const updated = await updateQuery.returning(['id']).executeTakeFirst();
  if (!updated) {
    const latest = await ctx.trx
      .selectFrom('ludy_kernel.conversation')
      .select(['assignee_user_id', 'assignment_manual'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', params.conversationId)
      .executeTakeFirst();
    return {
      conversationId: params.conversationId,
      assigned: false,
      assigneeUserId: latest?.assignee_user_id ?? params.currentAssigneeUserId,
      matchedRuleId: null,
      strategy: 'none',
      skippedReason: latest?.assignment_manual ? 'manual_override' : 'already_assigned',
    };
  }

  return {
    conversationId: params.conversationId,
    assigned: true,
    assigneeUserId: pickedUserId,
    matchedRuleId,
    strategy,
    skippedReason: null,
  };
}

async function validateRoutingRuleReferences(
  ctx: Pick<CommandContext, 'trx' | 'orgId'>,
  input: {
    channelProvider: ConversationRoutingProvider | null;
    channelConnectionId: string | null;
    assignMode: ConversationRoutingAssignMode;
    assigneeUserId: string | null;
    poolUserIds: readonly string[];
    skipMemberValidation?: boolean;
  },
): Promise<void> {
  if (input.channelConnectionId !== null) {
    const conn = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['id', 'provider'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.channelConnectionId)
      .executeTakeFirst();
    if (!conn) {
      throw new DomainError('CHANNEL_NOT_FOUND', 404, 'Không tìm thấy kênh này trong tổ chức');
    }
    if (input.channelProvider !== null && conn.provider !== input.channelProvider) {
      throw new DomainError(
        'ROUTING_CHANNEL_MISMATCH',
        422,
        'Kênh đã chọn không khớp với loại kênh của quy tắc',
      );
    }
  }

  if (input.skipMemberValidation) return;

  const userIdsToCheck = new Set<string>();
  if (input.assignMode === 'member' && input.assigneeUserId !== null) {
    userIdsToCheck.add(input.assigneeUserId);
  }
  for (const uid of input.poolUserIds) userIdsToCheck.add(uid);

  if (userIdsToCheck.size > 0) {
    const ids = [...userIdsToCheck];
    const validMembers = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select(['user_id', 'role'])
      .where('org_id', '=', ctx.orgId)
      .where('user_id', 'in', ids)
      .execute();
    const eligibleIds = new Set(
      validMembers.filter((m) => m.role !== 'viewer').map((m) => m.user_id),
    );
    for (const uid of ids) {
      if (!eligibleIds.has(uid)) {
        throw new DomainError(
          'ROUTING_MEMBER_NOT_ELIGIBLE',
          422,
          'Thành viên được chọn không thuộc nhóm có thể nhận hội thoại',
        );
      }
    }
  }
}

export const conversationRoutingSettings = defineQuery({
  name: 'kernel.conversation.routing_settings',
  input: z.strictObject({}),
  access: ALL,
  handler: async (ctx): Promise<ConversationRoutingSettings> => readRoutingSettings(ctx),
});

export const conversationRoutingSettingsSet = defineCommand({
  name: 'kernel.conversation.routing_settings_set',
  input: zConversationRoutingSettings,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  handler: async (ctx, input): Promise<ConversationRoutingSettings> => {
    const me = requireUser(ctx);
    await ctx.trx
      .insertInto('ludy_kernel.conversation_setting')
      .values({
        org_id: ctx.orgId,
        routing_enabled: input.routingEnabled,
        routing_fallback_mode: input.fallbackMode,
        overdue_reply_minutes: input.overdueReplyMinutes,
        set_by: me,
      })
      .onConflict((oc) =>
        oc.column('org_id').doUpdateSet({
          routing_enabled: input.routingEnabled,
          routing_fallback_mode: input.fallbackMode,
          overdue_reply_minutes: input.overdueReplyMinutes,
          set_by: me,
          updated_at: ctx.now,
        }),
      )
      .execute();
    ctx.audit({
      routing_enabled: input.routingEnabled,
      fallback_mode: input.fallbackMode,
      overdue_reply_minutes: input.overdueReplyMinutes,
    });
    return {
      routingEnabled: input.routingEnabled,
      fallbackMode: input.fallbackMode,
      overdueReplyMinutes: input.overdueReplyMinutes,
    };
  },
});

export const conversationRoutingRules = defineQuery({
  name: 'kernel.conversation.routing_rules',
  input: z.strictObject({}),
  access: ADMINS,
  handler: async (ctx): Promise<ConversationRoutingRuleList> => {
    const rows = await listRoutingRuleRows(ctx);
    return { rules: rows.map(toRuleView) };
  },
});

export const conversationRoutingRuleCreate = defineCommand({
  name: 'kernel.conversation.routing_rule_create',
  input: zConversationRoutingRuleCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  handler: async (ctx, input): Promise<ConversationRoutingRuleView> => {
    const me = requireUser(ctx);
    await acquireAdvisoryXactLock(ctx.trx, advisoryLockKey('kernel.conversation.routing_rules', ctx.orgId));
    const existing = await ctx.trx
      .selectFrom('ludy_kernel.conversation_routing_rule')
      .select(['id', 'priority'])
      .where('org_id', '=', ctx.orgId)
      .execute();
    if (existing.length >= CONVERSATION_ROUTING_RULES_MAX) {
      throw new DomainError(
        'ROUTING_RULES_LIMIT',
        422,
        `Tối đa ${CONVERSATION_ROUTING_RULES_MAX} quy tắc phân công tự động cho mỗi tổ chức`,
      );
    }
    await validateRoutingRuleReferences(ctx, {
      channelProvider: input.channelProvider,
      channelConnectionId: input.channelConnectionId,
      assignMode: input.assignMode,
      assigneeUserId: input.assigneeUserId,
      poolUserIds: input.poolUserIds,
      // Allow pausing a stale rule whose referenced member left or became a viewer.
      skipMemberValidation: !input.enabled,
    });
    clearRoutingTxCache(ctx.trx);
    const maxPriority = existing.reduce((max, r) => Math.max(max, r.priority), 0);
    const priority = input.priority ?? Math.min(10_000, maxPriority + 10);
    const row = (await ctx.trx
      .insertInto('ludy_kernel.conversation_routing_rule')
      .values({
        org_id: ctx.orgId,
        name: input.name,
        priority,
        enabled: input.enabled,
        channel_provider: input.channelProvider,
        channel_connection_id: input.channelConnectionId,
        conversation_kind: input.conversationKind,
        keyword_tags: input.keywordTags,
        assign_mode: input.assignMode,
        assignee_user_id: input.assignMode === 'member' ? input.assigneeUserId : null,
        pool_user_ids: input.assignMode === 'round_robin' ? input.poolUserIds : [],
        created_by: me,
        updated_by: me,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning([
        'id',
        'name',
        'priority',
        'enabled',
        'channel_provider',
        'channel_connection_id',
        'conversation_kind',
        'keyword_tags',
        'assign_mode',
        'assignee_user_id',
        'pool_user_ids',
        'created_at',
        'updated_at',
      ])
      .executeTakeFirstOrThrow()) as RoutingRuleRow;
    ctx.audit({
      rule_id: row.id,
      assign_mode: row.assign_mode,
      enabled: row.enabled,
      priority: row.priority,
      keyword_count: row.keyword_tags.length,
      pool_size: row.pool_user_ids.length,
    });
    return toRuleView(row);
  },
});

export const conversationRoutingRuleUpdate = defineCommand({
  name: 'kernel.conversation.routing_rule_update',
  input: zConversationRoutingRuleUpdate,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  target: (input) => ({ type: 'kernel.conversation_routing_rule', id: input.id }),
  handler: async (ctx, input): Promise<ConversationRoutingRuleView> => {
    const me = requireUser(ctx);
    const existing = await ctx.trx
      .selectFrom('ludy_kernel.conversation_routing_rule')
      .select(['id', 'priority'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('ROUTING_RULE_NOT_FOUND', 404, 'Không tìm thấy quy tắc phân công này');
    }
    await validateRoutingRuleReferences(ctx, {
      channelProvider: input.channelProvider,
      channelConnectionId: input.channelConnectionId,
      assignMode: input.assignMode,
      assigneeUserId: input.assigneeUserId,
      poolUserIds: input.poolUserIds,
      // Allow pausing a stale rule whose referenced member left or became a viewer.
      skipMemberValidation: !input.enabled,
    });
    clearRoutingTxCache(ctx.trx);
    const row = (await ctx.trx
      .updateTable('ludy_kernel.conversation_routing_rule')
      .set({
        name: input.name,
        priority: input.priority ?? existing.priority,
        enabled: input.enabled,
        channel_provider: input.channelProvider,
        channel_connection_id: input.channelConnectionId,
        conversation_kind: input.conversationKind,
        keyword_tags: input.keywordTags,
        assign_mode: input.assignMode,
        assignee_user_id: input.assignMode === 'member' ? input.assigneeUserId : null,
        pool_user_ids: input.assignMode === 'round_robin' ? input.poolUserIds : [],
        updated_by: me,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .returning([
        'id',
        'name',
        'priority',
        'enabled',
        'channel_provider',
        'channel_connection_id',
        'conversation_kind',
        'keyword_tags',
        'assign_mode',
        'assignee_user_id',
        'pool_user_ids',
        'created_at',
        'updated_at',
      ])
      .executeTakeFirstOrThrow()) as RoutingRuleRow;
    ctx.audit({
      rule_id: row.id,
      assign_mode: row.assign_mode,
      enabled: row.enabled,
      priority: row.priority,
      keyword_count: row.keyword_tags.length,
      pool_size: row.pool_user_ids.length,
    });
    return toRuleView(row);
  },
});

export const conversationRoutingRuleDelete = defineCommand({
  name: 'kernel.conversation.routing_rule_delete',
  input: zConversationRoutingRuleDelete,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  target: (input) => ({ type: 'kernel.conversation_routing_rule', id: input.id }),
  handler: async (ctx, input): Promise<{ id: string }> => {
    requireUser(ctx);
    const deleted = await ctx.trx
      .deleteFrom('ludy_kernel.conversation_routing_rule')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .returning('id')
      .executeTakeFirst();
    if (!deleted) {
      throw new DomainError('ROUTING_RULE_NOT_FOUND', 404, 'Không tìm thấy quy tắc phân công này');
    }
    await ctx.trx
      .deleteFrom('ludy_kernel.conversation_routing_cursor')
      .where('org_id', '=', ctx.orgId)
      .where('key', '=', `rule:${input.id}`)
      .execute();
    ctx.audit({ rule_id: deleted.id });
    return { id: deleted.id };
  },
});

export const conversationRoutingRuleReorder = defineCommand({
  name: 'kernel.conversation.routing_rule_reorder',
  input: zConversationRoutingRuleReorder,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  handler: async (ctx, input): Promise<ConversationRoutingRuleList> => {
    const me = requireUser(ctx);
    await acquireAdvisoryXactLock(ctx.trx, advisoryLockKey('kernel.conversation.routing_rules', ctx.orgId));
    const current = await ctx.trx
      .selectFrom('ludy_kernel.conversation_routing_rule')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .orderBy('priority', 'asc')
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute();
    const existingIds = new Set(current.map((r) => r.id));
    for (const id of input.ruleIds) {
      if (!existingIds.has(id)) {
        throw new DomainError('ROUTING_RULE_NOT_FOUND', 404, 'Không tìm thấy quy tắc phân công này');
      }
    }
    const orderedIds = [
      ...input.ruleIds,
      ...current.map((r) => r.id).filter((id) => !input.ruleIds.includes(id)),
    ];
    for (let i = 0; i < orderedIds.length; i += 1) {
      await ctx.trx
        .updateTable('ludy_kernel.conversation_routing_rule')
        .set({ priority: (i + 1) * 10, updated_by: me, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', orderedIds[i]!)
        .execute();
    }
    ctx.audit({ reordered_count: input.ruleIds.length });
    const rows = await listRoutingRuleRows(ctx);
    return { rules: rows.map(toRuleView) };
  },
});

export const conversationAutoAssign = defineCommand({
  name: 'kernel.conversation.auto_assign',
  input: zConversationAutoAssign,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  target: (input) => ({ type: 'kernel.conversation', id: input.conversationId }),
  handler: async (ctx, input): Promise<ConversationAutoAssigned> => {
    requireUser(ctx);
    // Take the org routing advisory lock before locking the conversation row so lock order matches ingest batches.
    await lockOrgRoutingIfEnabled(ctx);
    const conv = await ctx.trx
      .selectFrom('ludy_kernel.conversation')
      .select(['id', 'channel_connection_id', 'kind', 'assignee_user_id', 'assignment_manual'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.conversationId)
      .forUpdate()
      .executeTakeFirst();
    if (!conv) {
      throw new DomainError('CONVERSATION_NOT_FOUND', 404, 'Không tìm thấy hội thoại này');
    }
    const [conn, lastInboundMsg] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.channel_connection')
        .select('provider')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', conv.channel_connection_id)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_kernel.conversation_message')
        .select('body')
        .where('org_id', '=', ctx.orgId)
        .where('conversation_id', '=', conv.id)
        .where('direction', '=', 'in')
        .orderBy('seq', 'desc')
        .limit(1)
        .executeTakeFirst(),
    ]);
    if (!conn) {
      throw new DomainError('CHANNEL_NOT_FOUND', 404, 'Không tìm thấy kênh của hội thoại này');
    }
    const result = await autoAssignInboundConversation(ctx, {
      conversationId: conv.id,
      channelProvider: conn.provider,
      channelConnectionId: conv.channel_connection_id,
      conversationKind: conv.kind as ConversationKind,
      inboundText: lastInboundMsg?.body ?? '',
      currentAssigneeUserId: conv.assignee_user_id,
      assignmentManual: conv.assignment_manual,
      force: input.force === true,
    });
    ctx.audit({
      conversation_id: conv.id,
      assigned: result.assigned,
      matched_rule_id: result.matchedRuleId,
      strategy: result.strategy,
      skipped_reason: result.skippedReason,
    });
    return result;
  },
});

export const conversationWorkloadDigest = defineQuery({
  name: 'kernel.conversation.workload_digest',
  input: zConversationWorkloadDigestInput,
  access: ADMINS,
  handler: async (ctx, input): Promise<ConversationWorkloadDigest> => {
    const now = new Date();
    const nowMs = now.getTime();
    const windowDays = input.days ?? WORKLOAD_DIGEST_DAYS_DEFAULT;
    const since = new Date(nowMs - windowDays * 86_400_000);
    const settings = await readRoutingSettings(ctx);
    const overdueCutoff =
      settings.overdueReplyMinutes !== null
        ? new Date(nowMs - settings.overdueReplyMinutes * 60_000)
        : null;

    const [activeRuleRow, memberRows, availRows, openAggResult, latencyResult] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.conversation_routing_rule')
        .select(sql<string>`count(*)`.as('cnt'))
        .where('org_id', '=', ctx.orgId)
        .where('enabled', '=', true)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_kernel.tenant_member')
        .select(['user_id', 'role'])
        .where('org_id', '=', ctx.orgId)
        .where('role', 'in', ['owner', 'admin', 'member'])
        .execute(),
      ctx.trx
        .selectFrom('ludy_kernel.member_availability')
        .select(['user_id', 'status', 'until'])
        .where('org_id', '=', ctx.orgId)
        .execute(),
      // Bounded SQL aggregation by (assignee, provider) rather than pulling all open threads into Node memory.
      sql<{
        assignee_user_id: string | null;
        provider: string;
        open_count: number;
        new_count: number;
        overdue_count: number;
      }>`
        SELECT
          c.assignee_user_id::text AS assignee_user_id,
          ch.provider,
          count(*)::int AS open_count,
          count(*) FILTER (WHERE c.status = 'new')::int AS new_count,
          count(*) FILTER (
            WHERE c.status = 'new'
              AND ${overdueCutoff}::timestamptz IS NOT NULL
              AND c.last_inbound_at IS NOT NULL
              AND c.last_inbound_at <= ${overdueCutoff}::timestamptz
          )::int AS overdue_count
        FROM ludy_kernel.conversation c
        JOIN ludy_kernel.channel_connection ch
          ON ch.org_id = c.org_id AND ch.id = c.channel_connection_id
        WHERE c.org_id = ${ctx.orgId}::uuid
          AND c.status IN ('new', 'pending')
        GROUP BY c.assignee_user_id, ch.provider`.execute(ctx.trx),
      sql<{
        responder_user_id: string;
        provider: string;
        reply_minutes: number;
      }>`
        WITH recent AS (
          SELECT c.id, c.kind, ch.provider
          FROM ludy_kernel.conversation c
          JOIN ludy_kernel.channel_connection ch
            ON ch.org_id = c.org_id AND ch.id = c.channel_connection_id
          WHERE c.org_id = ${ctx.orgId}::uuid
            AND c.last_message_at >= ${since}::timestamptz
          ORDER BY c.last_message_at DESC
          LIMIT ${WORKLOAD_LATENCY_SCAN_LIMIT}
        ),
        first_in AS (
          SELECT DISTINCT ON (m.conversation_id)
            m.conversation_id,
            m.seq AS in_seq,
            CASE WHEN r.kind = 'email' THEN COALESCE(m.received_at, m.sent_at) ELSE m.sent_at END AS in_at
          FROM ludy_kernel.conversation_message m
          JOIN recent r ON r.id = m.conversation_id
          WHERE m.org_id = ${ctx.orgId}::uuid
            AND m.direction = 'in'
            AND m.author_kind = 'contact'
            AND (CASE WHEN r.kind = 'email' THEN COALESCE(m.received_at, m.sent_at) ELSE m.sent_at END) >= ${since}::timestamptz
          ORDER BY m.conversation_id, m.seq ASC
        ),
        first_out AS (
          SELECT DISTINCT ON (m.conversation_id)
            m.conversation_id,
            m.author_user_id AS responder_user_id,
            m.sent_at AS out_at
          FROM ludy_kernel.conversation_message m
          JOIN first_in fi ON fi.conversation_id = m.conversation_id
          WHERE m.org_id = ${ctx.orgId}::uuid
            AND m.direction = 'out'
            AND m.author_kind = 'member'
            AND m.author_user_id IS NOT NULL
            AND (m.send_state IS NULL OR m.send_state = 'sent')
            AND m.seq > fi.in_seq
            AND m.sent_at >= fi.in_at
          ORDER BY m.conversation_id, m.seq ASC
        )
        SELECT
          fo.responder_user_id,
          r.provider,
          GREATEST(0, ROUND(EXTRACT(EPOCH FROM (fo.out_at - fi.in_at)) / 60.0))::int AS reply_minutes
        FROM first_in fi
        JOIN first_out fo ON fo.conversation_id = fi.conversation_id
        JOIN recent r ON r.id = fi.conversation_id`.execute(ctx.trx),
    ]);

    const memberIds = memberRows.map((m) => m.user_id);
    const profiles = await memberProfiles(ctx.trx, memberIds);
    const availByUser = new Map(availRows.map((a) => [a.user_id, a]));

    const memberAcc = new Map<
      string,
      { openCount: number; newCount: number; overdueCount: number; replyMinutes: number[] }
    >();
    for (const uid of memberIds) {
      memberAcc.set(uid, { openCount: 0, newCount: 0, overdueCount: 0, replyMinutes: [] });
    }

    const channelAcc = new Map<
      string,
      { openCount: number; unassignedCount: number; overdueCount: number; replyMinutes: number[] }
    >();
    const ensureChannel = (provider: string) => {
      let entry = channelAcc.get(provider);
      if (!entry) {
        entry = { openCount: 0, unassignedCount: 0, overdueCount: 0, replyMinutes: [] };
        channelAcc.set(provider, entry);
      }
      return entry;
    };

    let totalOpen = 0;
    let totalNew = 0;
    let totalUnassigned = 0;
    let totalOverdue = 0;
    let totalAssignedOpen = 0;

    for (const row of openAggResult.rows) {
      const openCount = Number(row.open_count) || 0;
      const newCount = Number(row.new_count) || 0;
      const overdueCount = Number(row.overdue_count) || 0;
      totalOpen += openCount;
      totalNew += newCount;
      totalOverdue += overdueCount;

      const ch = ensureChannel(row.provider);
      ch.openCount += openCount;
      ch.overdueCount += overdueCount;

      if (row.assignee_user_id === null) {
        totalUnassigned += openCount;
        ch.unassignedCount += openCount;
      } else {
        totalAssignedOpen += openCount;
        const m = memberAcc.get(row.assignee_user_id);
        if (m) {
          m.openCount += openCount;
          m.newCount += newCount;
          m.overdueCount += overdueCount;
        }
      }
    }

    const allReplyMinutes: number[] = [];
    for (const row of latencyResult.rows) {
      const mins = Math.max(0, Number(row.reply_minutes) || 0);
      allReplyMinutes.push(mins);
      const ch = ensureChannel(row.provider);
      ch.replyMinutes.push(mins);
      const m = memberAcc.get(row.responder_user_id);
      if (m) m.replyMinutes.push(mins);
    }

    const members = memberIds
      .map((userId) => {
        const acc = memberAcc.get(userId)!;
        const profile = profiles.get(userId);
        const avail = availByUser.get(userId);
        const available =
          !avail || avail.status === 'available' || (avail.until !== null && avail.until.getTime() <= nowMs);
        const fallbackName = profile?.email ? profile.email.split('@')[0] ?? 'Member' : 'Member';
        const displayName = profile?.displayName?.trim() || fallbackName;
        const sharePercent =
          totalAssignedOpen > 0 ? Math.min(100, Math.round((acc.openCount / totalAssignedOpen) * 100)) : 0;
        return {
          userId,
          displayName,
          available,
          openCount: acc.openCount,
          newCount: acc.newCount,
          overdueCount: acc.overdueCount,
          repliedCount: acc.replyMinutes.length,
          medianFirstReplyMinutes: medianInteger(acc.replyMinutes),
          sharePercent,
        };
      })
      .sort((a, b) => b.openCount - a.openCount || a.displayName.localeCompare(b.displayName));

    const channels = [...channelAcc.entries()]
      .map(([provider, acc]) => ({
        provider,
        openCount: acc.openCount,
        unassignedCount: acc.unassignedCount,
        overdueCount: acc.overdueCount,
        medianFirstReplyMinutes: medianInteger(acc.replyMinutes),
      }))
      .sort((a, b) => b.openCount - a.openCount || a.provider.localeCompare(b.provider));

    return {
      windowDays,
      generatedAt: now.toISOString(),
      routingEnabled: settings.routingEnabled,
      fallbackMode: settings.fallbackMode,
      overdueReplyMinutes: settings.overdueReplyMinutes,
      activeRuleCount: Number(activeRuleRow?.cnt ?? 0),
      totalOpen,
      totalNew,
      totalUnassigned,
      totalOverdue,
      medianFirstReplyMinutes: medianInteger(allReplyMinutes),
      members,
      channels,
    };
  },
});

export const conversationRoutingAiGate = defineQuery({
  name: 'kernel.conversation.routing_ai_gate',
  input: z.strictObject({}),
  access: ADMINS,
  handler: async (ctx): Promise<{ stopped: boolean }> => {
    const res = await sql<{ stopped: boolean }>`
      SELECT (
        ludy_kernel.global_kill_switch_on('ai')
        OR EXISTS (
          SELECT 1 FROM ludy_kernel.kill_switch k
           WHERE k.org_id = ${ctx.orgId}::uuid
             AND k.released_at IS NULL
             AND (k.scope = 'org' OR (k.scope = 'module' AND k.target IN ('social', 'conversation', 'conversations')))
        )
      ) AS stopped`.execute(ctx.trx);
    return { stopped: Boolean(res.rows[0]?.stopped) };
  },
});

export const conversationRoutingCommands = [
  conversationRoutingSettingsSet,
  conversationRoutingRuleCreate,
  conversationRoutingRuleUpdate,
  conversationRoutingRuleDelete,
  conversationRoutingRuleReorder,
  conversationAutoAssign,
];

export const conversationRoutingQueries = [
  conversationRoutingSettings,
  conversationRoutingRules,
  conversationWorkloadDigest,
  conversationRoutingAiGate,
];
