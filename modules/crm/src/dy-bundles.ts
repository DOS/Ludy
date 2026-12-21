// SPDX-License-Identifier: AGPL-3.0-only
// One-write-path commands and queries for Dy's pre-staged CRM action bundles (#9313).
// Every state change commits inside Runtime.execute():
//   - crm.dy_bundle.list       CRM readers view pending/decided bundles (deal_inbound bundles follow conversation RLS).
//   - crm.dy_bundle.stage      System worker stores validated built-in AI or AI-off fallback bundles (idempotent).
//   - crm.dy_bundle.approve    Human CRM editor atomically applies all or selected items with optional inline edits;
//                              creates human tasks/next-step timeline updates and hands reply draft into composer (NEVER auto-sends).
//   - crm.dy_bundle.dismiss    Human CRM editor dismisses a pending bundle.
//   - crm.dy_bundle.queue_generate  R2 external marker queueing built-in AI bundle generation cleanly via outbox relay.
//   - crm.dy_bundle.expire     System TTL sweep marking expired pending bundles.
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  computeInboundSourceVersion,
  computeMcpSourceSnapshotToken,
  loadMcpInboundSnapshot,
  qualifyingInboundCustomerWhere,
  snapshotTokensEqual,
} from '@ludy/kernel';
import {
  DEAL_UPDATE_ACTIVITY_KIND,
  DY_BUNDLE_DEBOUNCE_MINUTES,
  DY_BUNDLE_ERASED_SOURCE_ID,
  DY_BUNDLE_ITEM_KINDS,
  DY_BUNDLE_SENTINEL_ITEMS_JSON,
  DY_BUNDLE_SOURCE_KINDS,
  DY_BUNDLE_TTL_DAYS,
  dyBundleConversationAdvisoryKey,
  dyBundlePartyEraseAdvisoryKey,
  isScrubbedDyBundleItems,
  zDyBundleApproveInput,
  zDyBundleApproveOutput,
  zDyBundleDismissInput,
  zDyBundleDismissOutput,
  zDyBundleGenerateRequestedEvent,
  zDyBundleItems,
  zDyBundleListInput,
  zDyBundleListOutput,
  zDyBundleView,
  zId,
  zonedInstant,
  type DyBundleApproveOutput,
  type DyBundleCoworker,
  type DyBundleDismissOutput,
  type DyBundleItemKind,
  type DyBundleItems,
  type DyBundleListOutput,
  type DyBundleMeetingSource,
  type DyBundleOrigin,
  type DyBundleSourceKind,
  type DyBundleStatus,
  type DyBundleView,
  type DyReplyDraftItem,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext } from '@ludy/kernel-runtime';
import { ERASED_PARTY_NAME } from './hygiene.ts';
import { closeNextSteps } from './next-steps.ts';
import { recordRepStyleEditDelta } from './rep-style.ts';

const ALL_ROLES: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const NOTE_ONLY_TITLE = 'Ghi chú từ cộng sự kinh doanh';
const RESTRICTED_NOTE_TASK_TITLE = 'Theo dõi cơ hội từ hội thoại khách hàng';
const RESTRICTED_PROPOSED_TASK_TITLE = 'Xử lý công việc cơ hội từ hội thoại khách hàng';
const RESTRICTED_MEETING_TASK_TITLE = 'Theo dõi cơ hội từ cuộc họp riêng tư';
const RESTRICTED_MEETING_PROPOSED_TITLE = 'Xử lý công việc cơ hội từ cuộc họp riêng tư';
const DEAL_NOTE_ACTIVITY_SUMMARY = 'Cập nhật cơ hội từ gợi ý của cộng sự kinh doanh';

interface BundleQueryRow {
  id: string;
  deal_id: string;
  deal_title: string;
  party_id: string;
  party_name: string;
  conversation_id: string | null;
  conv_visible?: boolean;
  source_kind: DyBundleSourceKind;
  source_id: string;
  source_occurred_at: Date;
  source_version: string | null;
  context_message_ids?: string[] | null;
  origin: DyBundleOrigin;
  coworker: DyBundleCoworker;
  tainted: boolean;
  status: DyBundleStatus;
  applied_items: DyBundleItemKind[] | null;
  edited_before_approve: boolean;
  items: unknown;
  decided_by: string | null;
  decided_at: Date | null;
  expires_at: Date;
  created_at: Date;
  updated_at: Date;
  cursor_at?: string;
}

const DAY_MS = 86_400_000;
const isoOf = (d: Date | string): string => (d instanceof Date ? d : new Date(d)).toISOString();
const dueIsoOf = (day: string | null): string | null =>
  day === null ? null : new Date(zonedInstant('Asia/Ho_Chi_Minh', day, 23 * 60 + 59)).toISOString();

function meetingBundleNeedsConversationAcl(origin: DyBundleOrigin, items: DyBundleItems): boolean {
  return origin === 'mcp' || items.replyDraft !== null;
}

function toBundleView(row: BundleQueryRow): DyBundleView {
  const parsedItems = zDyBundleItems.parse(row.items);
  return zDyBundleView.parse({
    id: row.id,
    dealId: row.deal_id,
    dealTitle: row.deal_title,
    partyId: row.party_id,
    partyName: row.party_name,
    conversationId: row.conv_visible === false ? null : row.conversation_id,
    sourceKind: row.source_kind,
    sourceId: row.source_id,
    sourceOccurredAt: isoOf(row.source_occurred_at),
    origin: row.origin,
    coworker: row.coworker,
    tainted: row.tainted,
    status: row.status,
    appliedItems: (row.applied_items ?? []).filter((k): k is DyBundleItemKind =>
      (DY_BUNDLE_ITEM_KINDS as readonly string[]).includes(k),
    ),
    editedBeforeApprove: row.edited_before_approve,
    items: parsedItems,
    decidedBy: row.decided_by,
    decidedAt: row.decided_at ? isoOf(row.decided_at) : null,
    expiresAt: isoOf(row.expires_at),
    createdAt: isoOf(row.created_at),
    updatedAt: isoOf(row.updated_at),
  });
}

function resolveBundleRequiredConversationId(params: {
  sourceKind: DyBundleSourceKind;
  origin: DyBundleOrigin;
  conversationId: string | null;
  storedItems: DyBundleItems;
  requested: ReadonlyArray<DyBundleItemKind>;
  verifiedReplyConvId: string | null;
}): string | null {
  if (params.sourceKind === 'deal_inbound') return params.conversationId;
  if (params.requested.includes('reply_draft')) return params.verifiedReplyConvId;
  if (params.sourceKind === 'meeting_published' && meetingBundleNeedsConversationAcl(params.origin, params.storedItems)) {
    return params.conversationId ?? params.storedItems.replyDraft?.conversationId ?? null;
  }
  return null;
}

async function fetchBundleViewById(ctx: CommandContext | Parameters<typeof dyBundleList.handler>[0], bundleId: string): Promise<DyBundleView | null> {
  const { rows } = await sql<BundleQueryRow>`
    SELECT b.id,
           b.deal_id,
           d.title AS deal_title,
           b.party_id,
           p.name AS party_name,
           b.conversation_id,
           CASE
             WHEN b.conversation_id IS NULL THEN true
             ELSE EXISTS (
               SELECT 1 FROM ludy_kernel.conversation c
               WHERE c.org_id = b.org_id AND c.id = b.conversation_id
             )
           END AS conv_visible,
           b.source_kind,
           b.source_id,
           b.source_occurred_at,
           b.origin,
           b.coworker,
           b.tainted,
           b.status,
           b.applied_items,
           b.edited_before_approve,
           b.items,
           b.decided_by,
           b.decided_at,
           b.expires_at,
           b.created_at,
           b.updated_at
    FROM ludy_crm.dy_action_bundle b
    JOIN ludy_crm.deal d ON d.org_id = b.org_id AND d.id = b.deal_id
    JOIN ludy_kernel.party p ON p.org_id = b.org_id AND p.id = b.party_id
    WHERE b.org_id = ${ctx.orgId}::uuid AND b.id = ${bundleId}::uuid
    LIMIT 1`.execute(ctx.trx);
  const row = rows[0];
  return row ? toBundleView(row) : null;
}

export interface StageDyBundleParams {
  dealId: string;
  partyId: string | null;
  conversationId: string | null;
  sourceKind: DyBundleSourceKind;
  sourceId: string;
  sourceOccurredAt: string;
  hasExplicitSourceOccurredAt?: boolean;
  sourceSnapshotToken?: string;
  idempotencyKey: string | null;
  expectedSourceVersion?: string | null;
  contextMessageIds?: readonly string[];
  origin: DyBundleOrigin;
  coworker: DyBundleCoworker;
  aiGrantId: string | null;
  agentRunRef: string | null;
  wakeEventId: string | null;
  items: DyBundleItems;
}

interface LockedDealRow {
  id: string;
  party_id: string;
  closed_at: Date | null;
  stage_kind: string;
  canonical_party_id: string;
  party_erased: boolean;
  canonical_bundle_party_id?: string | null;
}

interface LockedConversationRef {
  id: string;
  partyId: string | null;
  senderUnverified: boolean | null;
}

interface LockedPartyRow {
  id: string;
  duplicate_of: string | null;
  erased_at: Date | null;
  name: string;
}

const isPartyRowErased = (row: Pick<LockedPartyRow, 'erased_at' | 'name'>): boolean =>
  row.erased_at !== null || row.name === ERASED_PARTY_NAME;

async function lockOpenDeal(
  ctx: CommandContext,
  dealId: string,
  opts: { bundlePartyId?: string | null | undefined; closedMessage: string; notFoundMessage: string },
): Promise<LockedDealRow> {
  const dealRes = await sql<LockedDealRow>`
    SELECT d.id,
           d.party_id,
           d.closed_at,
           s.kind AS stage_kind,
           k.id AS canonical_party_id,
           (
             p.erased_at IS NOT NULL OR k.erased_at IS NOT NULL
             OR p.name = ${ERASED_PARTY_NAME} OR k.name = ${ERASED_PARTY_NAME}
           ) AS party_erased
           ${opts.bundlePartyId ? sql`, bk.id AS canonical_bundle_party_id` : sql``}
    FROM ludy_crm.deal d
    JOIN ludy_crm.pipeline_stage s ON s.org_id = d.org_id AND s.id = d.stage_id
    JOIN ludy_kernel.party p ON p.org_id = d.org_id AND p.id = d.party_id
    JOIN ludy_kernel.party k ON k.org_id = p.org_id AND k.id = coalesce(p.duplicate_of, p.id) AND k.duplicate_of IS NULL
    ${
      opts.bundlePartyId
        ? sql`LEFT JOIN ludy_kernel.party bp ON bp.org_id = d.org_id AND bp.id = ${opts.bundlePartyId}::uuid
              LEFT JOIN ludy_kernel.party bk ON bk.org_id = d.org_id AND bk.id = coalesce(bp.duplicate_of, bp.id) AND bk.duplicate_of IS NULL`
        : sql``
    }
    WHERE d.org_id = ${ctx.orgId}::uuid AND d.id = ${dealId}::uuid
    FOR SHARE OF d`.execute(ctx.trx);
  const deal = dealRes.rows[0];
  if (!deal) throw new DomainError('DEAL_NOT_FOUND', 404, opts.notFoundMessage);
  if (deal.closed_at !== null || deal.stage_kind !== 'open') {
    throw new DomainError('DEAL_CLOSED', 409, opts.closedMessage);
  }
  if (deal.party_erased) {
    throw new DomainError('PARTY_ERASED', 409, 'Liên hệ của cơ hội đã được xóa dữ liệu');
  }
  return deal;
}

async function lockDealConversation(
  ctx: CommandContext,
  conversationId: string,
  opts: { forReply: boolean; lockKeyShare?: boolean | undefined },
): Promise<LockedConversationRef> {
  const conv = await sql<{
    id: string;
    kind: string;
    intent: string | null;
    sender_unverified: boolean | null;
    party_id: string | null;
  }>`
    SELECT c.id,
           c.kind,
           c.intent,
           c.sender_unverified,
           c.party_id
    FROM ludy_kernel.conversation c
    WHERE c.org_id = ${ctx.orgId}::uuid AND c.id = ${conversationId}::uuid
    LIMIT 1
    ${opts.lockKeyShare ? sql`FOR KEY SHARE OF c` : sql``}`.execute(ctx.trx);
  const convRow = conv.rows[0];
  if (!convRow) {
    throw new DomainError('CONVERSATION_NOT_FOUND', 404, 'Không tìm thấy hội thoại được liên kết');
  }
  if (convRow.intent === 'spam') {
    throw new DomainError('CONVERSATION_KIND_INVALID', 422, 'Hội thoại đã được đánh dấu là thư rác');
  }
  if (opts.forReply && convRow.kind !== 'email' && convRow.kind !== 'direct') {
    throw new DomainError('CONVERSATION_KIND_INVALID', 422, 'Chỉ hỗ trợ hội thoại email hoặc tin nhắn trực tiếp');
  }
  if (!convRow.party_id) {
    throw new DomainError('CONVERSATION_PARTY_MISMATCH', 409, 'Hội thoại không khớp với khách hàng của cơ hội');
  }
  return {
    id: convRow.id,
    partyId: convRow.party_id.toLowerCase(),
    senderUnverified: convRow.sender_unverified,
  };
}

// Locks every referenced party row and its canonical kept party FOR SHARE in ascending id order
// (matching mark_duplicate, unmark_duplicate, and personalDataErase FOR NO KEY UPDATE), retrying
// via savepoint if duplicate_of shifts concurrently while waiting on the lock. Must run AFTER
// lockDealConversation so global lock order always remains deal -> conversation -> party -> ... -> dy_action_bundle
// (matching fillPartyContactFromConversation: conversation -> party).
async function lockCanonicalPartiesForShare(
  ctx: CommandContext,
  rawIds: ReadonlyArray<string>,
): Promise<{
  canonicalOf: (rawId: string) => {
    raw: LockedPartyRow | undefined;
    kept: LockedPartyRow | undefined;
    canonicalId: string | null;
    erased: boolean;
  };
}> {
  const targets = [...new Set(rawIds.map((id) => id.toLowerCase()))];
  if (targets.length === 0) {
    return {
      canonicalOf: () => ({ raw: undefined, kept: undefined, canonicalId: null, erased: true }),
    };
  }

  // Serialize behind active kernel.personal_data.erase via shared org barrier before locking any party row
  // so multi-row party FOR SHARE never inverts against personalDataErase post-initial party updates.
  await sql`SELECT pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended(${dyBundlePartyEraseAdvisoryKey(ctx.orgId)}, 0))`.execute(ctx.trx);

  const peekRes = await sql<{ id: string; duplicate_of: string | null }>`
    SELECT id, duplicate_of
    FROM ludy_kernel.party
    WHERE org_id = ${ctx.orgId}::uuid
      AND id = ANY(${targets}::uuid[])`.execute(ctx.trx);
  let guessedCanonical = new Map<string, string>(
    peekRes.rows.map((r) => [r.id.toLowerCase(), (r.duplicate_of ?? r.id).toLowerCase()]),
  );

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const lockIds = [...new Set([...targets, ...guessedCanonical.values()])].sort();
    await sql`SAVEPOINT dy_bundle_party_lock`.execute(ctx.trx);
    const lockedRes = await sql<LockedPartyRow>`
      SELECT id, duplicate_of, erased_at, name
      FROM ludy_kernel.party
      WHERE org_id = ${ctx.orgId}::uuid
        AND id = ANY(${lockIds}::uuid[])
      ORDER BY id ASC
      FOR SHARE`.execute(ctx.trx);
    const byId = new Map(lockedRes.rows.map((r) => [r.id.toLowerCase(), r]));

    let stable = true;
    const nextGuesses = new Map<string, string>();
    for (const id of targets) {
      const row = byId.get(id);
      if (!row) {
        if (guessedCanonical.has(id)) stable = false;
        continue;
      }
      const actualKept = (row.duplicate_of ?? row.id).toLowerCase();
      nextGuesses.set(id, actualKept);
      const keptRow = byId.get(actualKept);
      if (actualKept !== guessedCanonical.get(id) || !keptRow || keptRow.duplicate_of !== null) {
        stable = false;
        if (keptRow?.duplicate_of) {
          nextGuesses.set(id, keptRow.duplicate_of.toLowerCase());
        }
      }
    }

    if (stable) {
      await sql`RELEASE SAVEPOINT dy_bundle_party_lock`.execute(ctx.trx);
      return {
        canonicalOf: (rawId: string) => {
          const raw = byId.get(rawId.toLowerCase());
          if (!raw) return { raw: undefined, kept: undefined, canonicalId: null, erased: true };
          const canonicalId = (raw.duplicate_of ?? raw.id).toLowerCase();
          const kept = byId.get(canonicalId);
          const erased = isPartyRowErased(raw) || !kept || isPartyRowErased(kept);
          return { raw, kept, canonicalId, erased };
        },
      };
    }

    await sql`ROLLBACK TO SAVEPOINT dy_bundle_party_lock`.execute(ctx.trx);
    await sql`RELEASE SAVEPOINT dy_bundle_party_lock`.execute(ctx.trx);
    guessedCanonical = nextGuesses;
  }

  throw new DomainError('PARTY_CHANGING', 409, 'Liên hệ này đang được gộp hoặc tách; hãy thử lại');
}

async function lockAndVerifyDealParties(
  ctx: CommandContext,
  opts: {
    dealPartyId: string;
    requestedPartyId?: string | null | undefined;
    bundlePartyId?: string | null | undefined;
    conversation?: LockedConversationRef | null | undefined;
    requireVerifiedConversation?: boolean | undefined;
  },
): Promise<{ canonicalPartyId: string }> {
  const targets = [
    opts.dealPartyId,
    ...(opts.requestedPartyId ? [opts.requestedPartyId] : []),
    ...(opts.bundlePartyId ? [opts.bundlePartyId] : []),
    ...(opts.conversation?.partyId ? [opts.conversation.partyId] : []),
  ];
  const locked = await lockCanonicalPartiesForShare(ctx, targets);
  const dealParty = locked.canonicalOf(opts.dealPartyId);
  if (!dealParty.raw || !dealParty.canonicalId) {
    throw new DomainError('DEAL_NOT_FOUND', 404, 'Không tìm thấy cơ hội liên kết');
  }
  if (dealParty.erased) {
    throw new DomainError('PARTY_ERASED', 409, 'Liên hệ của cơ hội đã được xóa dữ liệu');
  }
  if (opts.requestedPartyId) {
    const reqParty = locked.canonicalOf(opts.requestedPartyId);
    if (!reqParty.raw || reqParty.erased || !reqParty.canonicalId) {
      throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ hợp lệ cho cơ hội');
    }
    if (reqParty.canonicalId !== dealParty.canonicalId) {
      throw new DomainError('PARTY_MISMATCH', 409, 'Liên hệ không khớp với cơ hội đã chọn');
    }
  }
  if (opts.bundlePartyId) {
    const bundleParty = locked.canonicalOf(opts.bundlePartyId);
    if (!bundleParty.raw || !bundleParty.canonicalId || bundleParty.canonicalId !== dealParty.canonicalId) {
      throw new DomainError('DEAL_PARTY_CHANGED', 409, 'Khách hàng của cơ hội đã thay đổi kể từ khi gợi ý được tạo');
    }
    if (bundleParty.erased) {
      throw new DomainError('PARTY_ERASED', 409, 'Liên hệ của cơ hội đã được xóa dữ liệu');
    }
  }
  if (opts.conversation) {
    const convParty = opts.conversation.partyId ? locked.canonicalOf(opts.conversation.partyId) : undefined;
    if (!convParty || !convParty.raw || convParty.erased || convParty.canonicalId !== dealParty.canonicalId) {
      throw new DomainError('CONVERSATION_PARTY_MISMATCH', 409, 'Hội thoại không khớp với khách hàng của cơ hội');
    }
    if (opts.requireVerifiedConversation && opts.conversation.senderUnverified !== false) {
      throw new DomainError('UNVERIFIED_SENDER', 409, 'Người gửi của hội thoại này chưa được xác minh');
    }
  }
  return { canonicalPartyId: dealParty.canonicalId };
}

interface InboundContextMessageRow {
  id: string;
  conversation_id: string;
  seq: number;
  direction: string;
  body: string;
  platform_removed_at: Date | null;
  hidden_at: Date | null;
}

async function fetchInboundContextMessages(
  ctx: Pick<CommandContext, 'trx' | 'orgId'>,
  conversationId: string,
  checkIds: readonly string[],
): Promise<InboundContextMessageRow[]> {
  if (checkIds.length === 0) return [];
  const { rows } = await sql<InboundContextMessageRow>`
    SELECT id, conversation_id, seq, direction, body, platform_removed_at, hidden_at
    FROM ludy_kernel.conversation_message
    WHERE org_id = ${ctx.orgId}::uuid
      AND conversation_id = ${conversationId}::uuid
      AND id = ANY(${checkIds}::uuid[])
    ORDER BY id`.execute(ctx.trx);
  return rows;
}

async function latestActiveVerifiedInboundSeq(
  ctx: Pick<CommandContext, 'trx' | 'orgId'>,
  conversationId: string,
  sourceOccurredAt: string,
): Promise<number> {
  const { rows } = await sql<{ seq: number }>`
    SELECT m.seq
    FROM ludy_kernel.conversation_message m
    WHERE m.org_id = ${ctx.orgId}::uuid
      AND m.conversation_id = ${conversationId}::uuid
      AND ${qualifyingInboundCustomerWhere({ historyCutoffSql: sql`${sourceOccurredAt}::timestamptz` })}
    ORDER BY m.seq DESC
    LIMIT 1`.execute(ctx.trx);
  return rows[0]?.seq ?? 0;
}

async function verifyInboundBundleMessages(
  ctx: Pick<CommandContext, 'trx' | 'orgId'>,
  opts: {
    conversationId: string;
    sourceId: string;
    contextIds: readonly string[];
    origin: DyBundleOrigin;
    expectedVersion: string | null;
    sourceOccurredAt: string;
    checkNewerSeq: boolean;
    newerMessageText: string;
    changedVersionText: string;
  },
): Promise<{ srcMsgs: InboundContextMessageRow[]; foundById: Map<string, InboundContextMessageRow> }> {
  const requiredIds = new Set<string>([
    ...(opts.origin === 'builtin' ? [opts.sourceId] : []),
    ...opts.contextIds,
  ]);
  const checkIds = [...new Set([opts.sourceId, ...opts.contextIds])].sort();
  const srcMsgs = await fetchInboundContextMessages(ctx, opts.conversationId, checkIds);
  const foundById = new Map(srcMsgs.map((m) => [m.id, m]));
  for (const reqId of requiredIds) {
    if (!foundById.has(reqId)) {
      throw new DomainError('MESSAGE_NOT_FOUND', 404, 'Không tìm thấy tin nhắn nguồn hoặc ngữ cảnh của gợi ý hành động');
    }
  }
  for (const msgRow of srcMsgs) {
    if (msgRow.direction !== 'in' || msgRow.platform_removed_at !== null || msgRow.hidden_at !== null) {
      throw new DomainError('MESSAGE_NOT_FOUND', 404, 'Tin nhắn nguồn hoặc ngữ cảnh đã bị xóa hoặc không còn hợp lệ');
    }
  }
  if (opts.expectedVersion !== null && computeInboundSourceVersion(srcMsgs) !== opts.expectedVersion) {
    throw new DomainError('CONTENT_CHANGED', 409, opts.changedVersionText);
  }
  if (opts.checkNewerSeq && srcMsgs.length > 0) {
    const maxCoveredSeq = srcMsgs.reduce((max, r) => (r.seq > max ? r.seq : max), 0);
    if ((await latestActiveVerifiedInboundSeq(ctx, opts.conversationId, opts.sourceOccurredAt)) > maxCoveredSeq) {
      throw new DomainError('CONTENT_CHANGED', 409, opts.newerMessageText);
    }
  }
  return { srcMsgs, foundById };
}

async function findStaleInboundBundleIds(
  ctx: Pick<CommandContext, 'trx' | 'orgId'>,
  inboundRows: ReadonlyArray<BundleQueryRow>,
): Promise<Set<string>> {
  const rows = inboundRows.filter(
    (r) =>
      r.source_kind === 'deal_inbound' &&
      r.conversation_id !== null &&
      (r.status === 'pending' || !isScrubbedDyBundleItems(r.items)),
  );
  const staleIds = new Set<string>();
  if (rows.length === 0) return staleIds;

  const convIds = [...new Set(rows.map((r) => r.conversation_id!))];
  const allCheckIds = [...new Set(rows.flatMap((r) => [r.source_id, ...(r.context_message_ids ?? [])]))];
  const pairMap = new Map<string, { conversationId: string; occurredAt: string }>();
  for (const r of rows) {
    if (r.status !== 'pending') continue;
    const occurredAt = isoOf(r.source_occurred_at);
    const key = `${r.conversation_id!}:${occurredAt}`;
    if (!pairMap.has(key)) pairMap.set(key, { conversationId: r.conversation_id!, occurredAt });
  }
  const pairs = [...pairMap.values()];
  const pairConvIds = pairs.map((p) => p.conversationId);
  const pairCutoffs = pairs.map((p) => p.occurredAt);

  const [msgsRes, latestSeqRes] = await Promise.all([
    sql<InboundContextMessageRow>`
      SELECT id, conversation_id, seq, direction, body, platform_removed_at, hidden_at
      FROM ludy_kernel.conversation_message
      WHERE org_id = ${ctx.orgId}::uuid
        AND conversation_id = ANY(${convIds}::uuid[])
        AND id = ANY(${allCheckIds}::uuid[])`.execute(ctx.trx),
    pairs.length > 0
      ? sql<{ conversation_id: string; cutoff_iso: string; max_seq: number | null }>`
          SELECT p.conversation_id,
                 to_char(p.cutoff_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS cutoff_iso,
                 latest.seq AS max_seq
          FROM ROWS FROM (
            pg_catalog.unnest(${pairConvIds}::uuid[]),
            pg_catalog.unnest(${pairCutoffs}::timestamptz[])
          ) AS p(conversation_id, cutoff_at)
          LEFT JOIN LATERAL (
            SELECT m.seq
            FROM ludy_kernel.conversation_message m
            WHERE m.org_id = ${ctx.orgId}::uuid
              AND m.conversation_id = p.conversation_id
              AND ${qualifyingInboundCustomerWhere({ historyCutoffSql: sql`p.cutoff_at` })}
            ORDER BY m.seq DESC
            LIMIT 1
          ) AS latest ON true`.execute(ctx.trx)
      : Promise.resolve({ rows: [] as Array<{ conversation_id: string; cutoff_iso: string; max_seq: number | null }> }),
  ]);

  const byConvAndId = new Map<string, Map<string, InboundContextMessageRow>>();
  for (const m of msgsRes.rows) {
    let convMap = byConvAndId.get(m.conversation_id);
    if (!convMap) {
      convMap = new Map();
      byConvAndId.set(m.conversation_id, convMap);
    }
    convMap.set(m.id, m);
  }
  const maxSeqByPair = new Map<string, number>();
  for (const r of latestSeqRes.rows) {
    maxSeqByPair.set(`${r.conversation_id}:${r.cutoff_iso}`, r.max_seq ?? 0);
  }

  for (const row of rows) {
    const convId = row.conversation_id!;
    const pairKey = `${convId}:${isoOf(row.source_occurred_at)}`;
    const convMap = byConvAndId.get(convId);
    const contextIds = [...new Set(row.context_message_ids ?? [])];
    const requiredIds = row.origin === 'builtin' ? [...new Set([row.source_id, ...contextIds])] : contextIds;
    if (requiredIds.some((id) => !convMap?.has(id))) {
      staleIds.add(row.id);
      continue;
    }
    const checkIds = [...new Set([row.source_id, ...contextIds])];
    const matched = checkIds.map((id) => convMap?.get(id)).filter((m): m is InboundContextMessageRow => m !== undefined);
    if (matched.some((m) => m.direction !== 'in' || m.platform_removed_at !== null || m.hidden_at !== null)) {
      staleIds.add(row.id);
      continue;
    }
    if (row.source_version !== null && computeInboundSourceVersion(matched) !== row.source_version) {
      staleIds.add(row.id);
      continue;
    }
    if (row.status === 'pending' && matched.length > 0) {
      const maxCoveredSeq = matched.reduce((max, r) => (r.seq > max ? r.seq : max), 0);
      if ((maxSeqByPair.get(pairKey) ?? 0) > maxCoveredSeq) {
        staleIds.add(row.id);
      }
    }
  }
  return staleIds;
}

async function visibleMeetingPairs(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'query' | 'installed' | 'appEnabled'>,
  checks: ReadonlyArray<{ meetingId: string; dealId: string; requireDealLink: boolean }>,
  opts?: { lockShare?: boolean },
): Promise<{ visibleKeys: Set<string>; restrictedKeys: Set<string>; versionsByKey: Map<string, string> }> {
  if (checks.length === 0 || !ctx.installed('meetings')) {
    return { visibleKeys: new Set(), restrictedKeys: new Set(), versionsByKey: new Map() };
  }
  if (ctx.appEnabled && !(await ctx.appEnabled('meetings'))) {
    return { visibleKeys: new Set(), restrictedKeys: new Set(), versionsByKey: new Map() };
  }
  try {
    const res = await ctx.query<{ visibleKeys: string[]; restrictedKeys: string[]; versionsByKey?: Record<string, string> }>(
      'meetings.dy_bundle.visible_for_user',
      {
        checks,
        ...(opts?.lockShare ? { lockShare: true } : {}),
      },
    );
    if (res.status !== 'ok') return { visibleKeys: new Set(), restrictedKeys: new Set(), versionsByKey: new Map() };
    return {
      visibleKeys: new Set(res.value.visibleKeys),
      restrictedKeys: new Set(res.value.restrictedKeys),
      versionsByKey: new Map(Object.entries(res.value.versionsByKey ?? {})),
    };
  } catch (error) {
    if (error instanceof DomainError && (error.status === 403 || error.status === 404)) {
      return { visibleKeys: new Set(), restrictedKeys: new Set(), versionsByKey: new Map() };
    }
    throw error;
  }
}

/** Shared transactional helper staging one pending Dy bundle safely (used by built-in worker & MCP tool). */
export async function stageDyBundleRow(
  ctx: CommandContext,
  params: StageDyBundleParams,
): Promise<{ created: boolean; bundle: DyBundleView }> {
  const deal = await lockOpenDeal(ctx, params.dealId, {
    notFoundMessage: 'Không tìm thấy cơ hội này',
    closedMessage: 'Cơ hội này đã đóng, không thể tạo gợi ý hành động',
  });
  if (params.partyId !== null) {
    const reqParty = await sql<{ canonical_id: string; erased: boolean }>`
      SELECT coalesce(p.duplicate_of, p.id) AS canonical_id,
             (p.erased_at IS NOT NULL OR p.name = ${ERASED_PARTY_NAME}) AS erased
      FROM ludy_kernel.party p
      WHERE p.org_id = ${ctx.orgId}::uuid AND p.id = ${params.partyId}::uuid
      LIMIT 1`.execute(ctx.trx);
    const resolved = reqParty.rows[0];
    if (!resolved || resolved.erased) {
      throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ hợp lệ cho cơ hội');
    }
    if (resolved.canonical_id !== deal.canonical_party_id) {
      throw new DomainError('PARTY_MISMATCH', 409, 'Liên hệ không khớp với cơ hội đã chọn');
    }
  }

  const parsedItems = zDyBundleItems.parse(params.items);
  if (params.origin === 'mcp' && (!params.sourceSnapshotToken || params.sourceSnapshotToken.trim() === '')) {
    throw new DomainError('VALIDATION', 422, 'Thiếu mã kiểm tra ảnh chụp nguồn (sourceSnapshotToken)');
  }
  let resolvedSourceVersion: string | null = null;
  let storedContextMessageIds: string[] = [];

  if (params.sourceKind === 'deal_inbound' && !params.conversationId) {
    throw new DomainError('CONVERSATION_REQUIRED', 422, 'Gợi ý từ tin nhắn/email đến phải gắn với một hội thoại');
  }
  const replyConvId = parsedItems.replyDraft?.conversationId ?? null;
  if (params.conversationId !== null && replyConvId !== null && replyConvId !== params.conversationId) {
    throw new DomainError('CONVERSATION_MISMATCH', 409, 'Hội thoại phản hồi không khớp với hội thoại đã liên kết');
  }
  const effectiveConversationId = params.conversationId ?? replyConvId;
  const requireVerifiedConversation =
    params.sourceKind === 'deal_inbound' || params.origin === 'mcp' || parsedItems.replyDraft !== null;
  const lockedConversation =
    effectiveConversationId !== null
      ? await lockDealConversation(ctx, effectiveConversationId, { forReply: true, lockKeyShare: true })
      : null;

  const { canonicalPartyId } = await lockAndVerifyDealParties(ctx, {
    dealPartyId: deal.party_id,
    requestedPartyId: params.partyId,
    conversation: lockedConversation,
    requireVerifiedConversation,
  });

  if (params.sourceKind === 'deal_inbound' && effectiveConversationId) {
    // Hold SHARED conversation-bundle lock through INSERT/commit so concurrent event.removed / edit /
    // partial purge / new customer message either completes first (seen in fresh SELECT below) or waits in scrub helpers.
    // Plain SELECT without FOR SHARE avoids both MCP UPDATE-RLS rejection and conversation_message <-> advisory lock cycles.
    await sql`SELECT pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended(${dyBundleConversationAdvisoryKey(ctx.orgId, effectiveConversationId)}, 0))`.execute(ctx.trx);
    const contextIds = [...new Set(params.contextMessageIds ?? [])];
    const { srcMsgs } = await verifyInboundBundleMessages(ctx, {
      conversationId: effectiveConversationId,
      sourceId: params.sourceId,
      contextIds,
      origin: params.origin,
      expectedVersion: params.origin === 'builtin' ? (params.expectedSourceVersion ?? null) : null,
      sourceOccurredAt: params.sourceOccurredAt,
      checkNewerSeq: params.origin === 'builtin',
      newerMessageText: 'Hội thoại vừa có tin nhắn mới từ khách hàng trước khi lưu gợi ý',
      changedVersionText: 'Tin nhắn khách hàng đã thay đổi trước khi lưu gợi ý',
    });
    if (params.origin === 'builtin') {
      resolvedSourceVersion = computeInboundSourceVersion(srcMsgs);
      storedContextMessageIds = [...new Set([params.sourceId, ...contextIds])];
    } else {
      const checkIds = [...new Set([params.sourceId, ...contextIds])].sort();
      if (params.hasExplicitSourceOccurredAt) {
        const { rows: newerRows } = await sql<{ hit: number }>`
          SELECT 1 AS hit
          FROM ludy_kernel.conversation_message m
          WHERE m.org_id = ${ctx.orgId}::uuid
            AND m.conversation_id = ${effectiveConversationId}::uuid
            AND ${qualifyingInboundCustomerWhere({ historyCutoffSql: sql`${params.sourceOccurredAt}::timestamptz` })}
            AND (CASE WHEN m.kind = 'email' THEN m.received_at ELSE m.sent_at END) > ${params.sourceOccurredAt}::timestamptz
            ${checkIds.length > 0 ? sql`AND NOT (m.id = ANY(${checkIds}::uuid[]))` : sql``}
          LIMIT 1`.execute(ctx.trx);
        if (newerRows[0]) {
          throw new DomainError('CONTENT_CHANGED', 409, 'Hội thoại vừa có tin nhắn mới từ khách hàng trước khi lưu gợi ý');
        }
      }
      const inboundSnapshot = await loadMcpInboundSnapshot(ctx.trx, ctx.orgId, effectiveConversationId);
      if (!params.sourceSnapshotToken || !snapshotTokensEqual(params.sourceSnapshotToken, inboundSnapshot.snapshotToken)) {
        throw new DomainError(
          'CONTENT_CHANGED',
          409,
          'Nội dung hội thoại đã thay đổi kể từ lúc đọc; vui lòng đọc lại ngữ cảnh hội thoại trước khi lưu gợi ý',
        );
      }
      const latestMsgs = inboundSnapshot.messages;
      const snapshotById = new Map<string, { id: string; body: string }>();
      if (latestMsgs[0]) {
        snapshotById.set(latestMsgs[0].id, { id: latestMsgs[0].id, body: latestMsgs[0].body });
      }
      for (const m of srcMsgs) {
        if (snapshotById.size < 20) snapshotById.set(m.id, { id: m.id, body: m.body });
      }
      for (const m of latestMsgs) {
        if (snapshotById.size < 20) snapshotById.set(m.id, { id: m.id, body: m.body });
      }
      const snapshotMsgs = [...snapshotById.values()];
      if (snapshotMsgs.length > 0) {
        resolvedSourceVersion = computeInboundSourceVersion(snapshotMsgs);
        storedContextMessageIds = snapshotMsgs.map((m) => m.id);
      }
    }
  }

  if (params.origin === 'mcp' && params.sourceKind === 'meeting_published') {
    if (!ctx.installed('meetings') || (ctx.appEnabled && !(await ctx.appEnabled('meetings')))) {
      throw new DomainError('MEETING_NOT_FOUND', 404, 'Cuộc họp chưa công bố hoặc không chia sẻ với công ty');
    }
    const sourceMeetingId = params.sourceId.toLowerCase();
    try {
      // Acquire meetings.dy_bundle SHARED lock and re-verify visibility AFTER locking so concurrent
      // delete/shred/redact/clear serializes strictly with MCP INSERT (#9313).
      const live = await ctx.query<{ visibleIds: string[]; versionsById?: Record<string, string> }>('meetings.mcp.visible_ids', {
        meetingIds: [sourceMeetingId],
        lockShare: true,
      });
      if (live.status !== 'ok' || !live.value.visibleIds.includes(sourceMeetingId)) {
        throw new DomainError('MEETING_NOT_FOUND', 404, 'Cuộc họp chưa công bố hoặc không chia sẻ với công ty');
      }
      const prefetched = ctx.prefetchedQuery?.<{ visibleIds: string[]; versionsById?: Record<string, string> }>(
        'meetings.mcp.visible_ids',
        { meetingIds: [sourceMeetingId] },
      );
      if (prefetched && (prefetched.status !== 'ok' || !prefetched.value.visibleIds.includes(sourceMeetingId))) {
        throw new DomainError('MEETING_NOT_FOUND', 404, 'Cuộc họp chưa công bố hoặc không chia sẻ với công ty');
      }
      // Always read live version inside the locked write transaction (never fall back to pre-tx mcpPrefetch) (#9313).
      const version = live.value.versionsById?.[sourceMeetingId] ?? null;
      if (!version) {
        throw new DomainError('MEETING_NOT_FOUND', 404, 'Cuộc họp chưa công bố hoặc không chia sẻ với công ty');
      }
      if (prefetched?.status === 'ok') {
        const prefetchedVersion = prefetched.value.versionsById?.[sourceMeetingId];
        if (prefetchedVersion && prefetchedVersion !== version) {
          throw new DomainError(
            'CONTENT_CHANGED',
            409,
            'Biên bản cuộc họp đã thay đổi hoặc được công bố lại; vui lòng đọc lại trước khi lưu gợi ý',
          );
        }
      }
      const expectedToken = computeMcpSourceSnapshotToken({
        orgId: ctx.orgId,
        sourceKind: 'meeting_published',
        scopeId: sourceMeetingId,
        canonicalVersion: version,
      });
      if (!params.sourceSnapshotToken || !snapshotTokensEqual(params.sourceSnapshotToken, expectedToken)) {
        throw new DomainError(
          'CONTENT_CHANGED',
          409,
          'Biên bản cuộc họp đã thay đổi hoặc bị chỉnh sửa kể từ lúc đọc; vui lòng đọc lại trước khi lưu gợi ý',
        );
      }
      resolvedSourceVersion = version;
    } catch (error) {
      if (error instanceof DomainError && (error.code === 'MEETING_NOT_FOUND' || error.code === 'CONTENT_CHANGED')) throw error;
      if (error instanceof DomainError && (error.status === 403 || error.status === 404)) {
        throw new DomainError('MEETING_NOT_FOUND', 404, 'Cuộc họp chưa công bố hoặc không chia sẻ với công ty');
      }
      throw error;
    }
  }

  // Revalidate and FOR SHARE-lock builtin meeting source inside the staging transaction so
  // concurrent redaction/deletion/shredding cannot race with external AI generation (#9313).
  if (params.origin === 'builtin' && params.sourceKind === 'meeting_published') {
    if (!ctx.installed('meetings') || (ctx.appEnabled && !(await ctx.appEnabled('meetings')))) {
      throw new DomainError('MEETING_NOT_FOUND', 404, 'Cuộc họp chưa công bố hoặc không còn khả dụng');
    }
    let freshSource: DyBundleMeetingSource | null = null;
    try {
      const res = await ctx.query<DyBundleMeetingSource | null>('meetings.dy_bundle.source', {
        meetingId: params.sourceId,
      });
      freshSource = res.status === 'ok' ? res.value : null;
    } catch (error) {
      if (error instanceof DomainError && (error.status === 403 || error.status === 404)) {
        throw new DomainError('MEETING_NOT_FOUND', 404, 'Cuộc họp chưa công bố hoặc không còn khả dụng');
      }
      throw error;
    }
    if (!freshSource || !freshSource.dealIds.includes(deal.id)) {
      throw new DomainError('MEETING_NOT_FOUND', 404, 'Cuộc họp chưa công bố, đã xóa hoặc không còn liên kết cơ hội');
    }
    if (params.expectedSourceVersion && freshSource.sourceVersion !== params.expectedSourceVersion) {
      throw new DomainError('CONTENT_CHANGED', 409, 'Nội dung cuộc họp đã thay đổi hoặc bị che bớt trước khi lưu gợi ý');
    }
    resolvedSourceVersion = freshSource.minutesVersion;
  }

  if (params.origin === 'builtin') {
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`crm.dy_bundle:${ctx.orgId}:${deal.id}:${params.sourceKind}`}, 0))`.execute(ctx.trx);
    if (params.idempotencyKey) {
      const existingByKey = await sql<{ id: string }>`
        SELECT id FROM ludy_crm.dy_action_bundle
        WHERE org_id = ${ctx.orgId}::uuid AND idempotency_key = ${params.idempotencyKey}
        LIMIT 1`.execute(ctx.trx);
      if (existingByKey.rows[0]) {
        const view = await fetchBundleViewById(ctx, existingByKey.rows[0].id);
        if (view) {
          ctx.audit({ bundleId: view.id, dealId: view.dealId, origin: view.origin, created: false });
          return { created: false, bundle: view };
        }
      }
    }
    const recentBuiltin = await sql<{ id: string }>`
      SELECT id FROM ludy_crm.dy_action_bundle
      WHERE org_id = ${ctx.orgId}::uuid
        AND origin = 'builtin'
        AND NOT (source_kind = 'meeting_published' AND status = 'dismissed' AND decided_by IS NULL)
        AND (
          (deal_id = ${deal.id}::uuid AND source_kind = ${params.sourceKind})
          ${
            params.sourceKind === 'deal_inbound' && effectiveConversationId
              ? sql`OR (source_kind = 'deal_inbound' AND conversation_id = ${effectiveConversationId}::uuid)`
              : sql``
          }
        )
        AND created_at >= pg_catalog.now() - pg_catalog.make_interval(mins => ${DY_BUNDLE_DEBOUNCE_MINUTES}::int)
      ORDER BY created_at DESC, id DESC
      LIMIT 1`.execute(ctx.trx);
    if (recentBuiltin.rows[0]) {
      const view = await fetchBundleViewById(ctx, recentBuiltin.rows[0].id);
      if (view) {
        ctx.audit({ bundleId: view.id, dealId: view.dealId, origin: view.origin, created: false });
        return { created: false, bundle: view };
      }
    }
  }

  const expiresAt = new Date(ctx.now.getTime() + DY_BUNDLE_TTL_DAYS * DAY_MS);
  const { rows: inserted } = await sql<{ id: string }>`
    INSERT INTO ludy_crm.dy_action_bundle (
      org_id,
      deal_id,
      party_id,
      conversation_id,
      source_kind,
      source_id,
      source_occurred_at,
      source_version,
      context_message_ids,
      idempotency_key,
      origin,
      coworker,
      tainted,
      ai_grant_id,
      agent_run_ref,
      wake_event_id,
      status,
      applied_items,
      edited_before_approve,
      items,
      expires_at,
      created_at,
      updated_at
    )
    VALUES (
      ${ctx.orgId}::uuid,
      ${deal.id}::uuid,
      ${canonicalPartyId}::uuid,
      ${effectiveConversationId}::uuid,
      ${params.sourceKind},
      ${params.sourceId}::uuid,
      ${params.sourceOccurredAt}::timestamptz,
      ${resolvedSourceVersion},
      ${storedContextMessageIds}::uuid[],
      ${params.idempotencyKey},
      ${params.origin},
      ${params.coworker},
      true,
      ${params.aiGrantId}::uuid,
      ${params.agentRunRef},
      ${params.wakeEventId},
      'pending',
      '{}'::text[],
      false,
      ${JSON.stringify(parsedItems)}::jsonb,
      ${expiresAt},
      ${ctx.now},
      ${ctx.now}
    )
    ON CONFLICT (org_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
    RETURNING id`.execute(ctx.trx);

  const insertedId = inserted[0]?.id;
  if (insertedId) {
    const view = await fetchBundleViewById(ctx, insertedId);
    if (!view) throw new DomainError('BUNDLE_NOT_FOUND', 500, 'Không đọc lại được gói hành động vừa lưu');
    ctx.audit({ bundleId: view.id, dealId: view.dealId, origin: view.origin, created: true });
    return { created: true, bundle: view };
  }

  if (!params.idempotencyKey) {
    throw new DomainError('BUNDLE_STAGE_CONFLICT', 409, 'Không thể lưu gói hành động lúc này');
  }
  const existing = await sql<{ id: string }>`
    SELECT id FROM ludy_crm.dy_action_bundle
    WHERE org_id = ${ctx.orgId}::uuid AND idempotency_key = ${params.idempotencyKey}
    LIMIT 1`.execute(ctx.trx);
  const existingId = existing.rows[0]?.id;
  if (!existingId) {
    throw new DomainError('BUNDLE_STAGE_CONFLICT', 409, 'Không tìm thấy gói hành động trùng khóa idempotency');
  }
  const view = await fetchBundleViewById(ctx, existingId);
  if (!view) throw new DomainError('BUNDLE_NOT_FOUND', 500, 'Không đọc được gói hành động hiện có');
  ctx.audit({ bundleId: view.id, dealId: view.dealId, origin: view.origin, created: false });
  return { created: false, bundle: view };
}

export const zDyBundleStageInput = z.strictObject({
  dealId: zId,
  partyId: zId,
  conversationId: zId.nullable(),
  sourceKind: z.enum(DY_BUNDLE_SOURCE_KINDS),
  sourceId: zId,
  sourceOccurredAt: z.iso.datetime({ offset: true }),
  idempotencyKey: z.string().trim().min(1).max(200),
  expectedSourceVersion: z.string().trim().min(1).max(128).optional(),
  contextMessageIds: z.array(zId).max(10).optional(),
  items: zDyBundleItems,
});

export const dyBundleStage = defineCommand({
  name: 'crm.dy_bundle.stage',
  input: zDyBundleStageInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới tạo gói hành động tự động');
    }
    return stageDyBundleRow(ctx, {
      dealId: input.dealId,
      partyId: input.partyId,
      conversationId: input.conversationId,
      sourceKind: input.sourceKind,
      sourceId: input.sourceId,
      sourceOccurredAt: input.sourceOccurredAt,
      idempotencyKey: input.idempotencyKey,
      expectedSourceVersion: input.expectedSourceVersion ?? null,
      ...(input.contextMessageIds ? { contextMessageIds: input.contextMessageIds } : {}),
      origin: 'builtin',
      coworker: 'sales',
      aiGrantId: null,
      agentRunRef: null,
      wakeEventId: null,
      items: input.items,
    });
  },
});

// Declared R2/external because the emitted event triggers QUEUES.crmDyBundleGenerate (provider:ai egress).
export const dyBundleQueueGenerate = defineCommand({
  name: 'crm.dy_bundle.queue_generate',
  input: zDyBundleGenerateRequestedEvent,
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  handler: async (ctx, input): Promise<{ queued: boolean }> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới xếp hàng tạo gói hành động AI');
    }
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`crm.dy_bundle:${ctx.orgId}:${input.dealId}:${input.sourceKind}`}, 0))`.execute(ctx.trx);
    const { rows: existing } = await sql<{ blocked: boolean }>`
      SELECT (
        EXISTS (
          SELECT 1 FROM ludy_crm.dy_action_bundle b
          WHERE b.org_id = ${ctx.orgId}::uuid
            AND (
              b.idempotency_key = ${input.bundleKey}
              OR (
                b.origin = 'builtin'
                AND b.deal_id = ${input.dealId}::uuid
                AND b.source_kind = ${input.sourceKind}
                AND NOT (b.source_kind = 'meeting_published' AND b.status = 'dismissed' AND b.decided_by IS NULL)
                AND b.created_at >= pg_catalog.now() - pg_catalog.make_interval(mins => ${DY_BUNDLE_DEBOUNCE_MINUTES}::int)
              )
              ${
                input.sourceKind === 'deal_inbound' && input.conversationId
                  ? sql`OR (
                      b.origin = 'builtin'
                      AND b.source_kind = 'deal_inbound'
                      AND b.conversation_id = ${input.conversationId}::uuid
                      AND b.created_at >= pg_catalog.now() - pg_catalog.make_interval(mins => ${DY_BUNDLE_DEBOUNCE_MINUTES}::int)
                    )`
                  : sql``
              }
            )
        )
        OR EXISTS (
          SELECT 1 FROM ludy_kernel.outbox_event e
          WHERE e.org_id = ${ctx.orgId}::uuid
            AND e.type = 'crm.dy_bundle.generate_requested'
            AND e.created_at >= pg_catalog.now() - pg_catalog.make_interval(mins => ${DY_BUNDLE_DEBOUNCE_MINUTES}::int)
            AND (
              e.payload ->> 'bundleKey' = ${input.bundleKey}
              OR (
                e.payload ->> 'dealId' = ${input.dealId}
                AND e.payload ->> 'sourceKind' = ${input.sourceKind}
                ${
                  input.sourceKind === 'meeting_published' && input.minutesVersion
                    ? sql`AND (e.payload ->> 'minutesVersion') IS NOT DISTINCT FROM ${input.minutesVersion}`
                    : sql``
                }
              )
              ${
                input.sourceKind === 'deal_inbound' && input.conversationId
                  ? sql`OR (e.payload ->> 'sourceKind' = 'deal_inbound' AND e.payload ->> 'conversationId' = ${input.conversationId})`
                  : sql``
              }
            )
        )
      ) AS blocked`.execute(ctx.trx);
    if (existing[0]?.blocked) return { queued: false };
    await ctx.emit('crm.dy_bundle.generate_requested', input);
    ctx.audit({ dealId: input.dealId, sourceKind: input.sourceKind, sourceId: input.sourceId, queued: true });
    return { queued: true };
  },
});

export const dyBundleList = defineQuery({
  name: 'crm.dy_bundle.list',
  input: zDyBundleListInput,
  access: ALL_ROLES,
  handler: async (ctx, input): Promise<DyBundleListOutput> => {
    if (ctx.actor.type === 'user' && ctx.actor.mcp !== undefined) {
      throw new DomainError('FORBIDDEN', 403, 'Vui lòng dùng công cụ MCP dành cho danh sách cơ hội');
    }
    const pageSize = 50;
    const maxPages = 20;
    const visibleRows: BundleQueryRow[] = [];
    let cursor: { createdAt: string; id: string } | null = null;

    for (let page = 0; page < maxPages && visibleRows.length < input.limit; page += 1) {
      const pageResult: { rows: BundleQueryRow[] } = await sql<BundleQueryRow>`
        SELECT b.id,
               b.deal_id,
               d.title AS deal_title,
               b.party_id,
               p.name AS party_name,
               b.conversation_id,
               CASE
                 WHEN b.conversation_id IS NULL THEN true
                 ELSE EXISTS (
                   SELECT 1 FROM ludy_kernel.conversation c
                   WHERE c.org_id = b.org_id AND c.id = b.conversation_id
                 )
               END AS conv_visible,
               b.source_kind,
               b.source_id,
               b.source_occurred_at,
               b.source_version,
               b.context_message_ids,
               b.origin,
               b.coworker,
               b.tainted,
               b.status,
               b.applied_items,
               b.edited_before_approve,
               b.items,
               b.decided_by,
               b.decided_at,
               b.expires_at,
               b.created_at,
               b.updated_at,
               to_char(b.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at
        FROM ludy_crm.dy_action_bundle b
        JOIN ludy_crm.deal d ON d.org_id = b.org_id AND d.id = b.deal_id
        JOIN ludy_kernel.party p ON p.org_id = b.org_id AND p.id = b.party_id
        WHERE b.org_id = ${ctx.orgId}::uuid
          ${input.dealId ? sql`AND b.deal_id = ${input.dealId}::uuid` : sql``}
          ${input.conversationId ? sql`AND b.conversation_id = ${input.conversationId}::uuid` : sql``}
          ${input.partyId ? sql`AND b.party_id = ${input.partyId}::uuid` : sql``}
          ${input.status ? sql`AND b.status = ${input.status}` : sql`AND b.status <> 'expired'`}
          AND (
            (
              b.source_kind <> 'deal_inbound'
              AND (
                b.origin <> 'mcp'
                OR b.conversation_id IS NULL
                OR EXISTS (
                  SELECT 1 FROM ludy_kernel.conversation c
                  WHERE c.org_id = b.org_id AND c.id = b.conversation_id
                )
              )
            )
            OR (
              b.conversation_id IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM ludy_kernel.conversation c
                WHERE c.org_id = b.org_id AND c.id = b.conversation_id
              )
            )
          )
          ${
            cursor
              ? sql`AND (b.created_at, b.id) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`
              : sql``
          }
        ORDER BY b.created_at DESC, b.id DESC
        LIMIT ${pageSize}`.execute(ctx.trx);
      const { rows } = pageResult;

      if (rows.length === 0) break;

      const aclFilteredRows = rows.filter((r: BundleQueryRow) => {
        if (r.source_kind !== 'meeting_published' || r.conv_visible !== false) return true;
        const parsed = zDyBundleItems.safeParse(r.items);
        return parsed.success && !meetingBundleNeedsConversationAcl(r.origin, parsed.data);
      });
      const aclAllowedIds = new Set(aclFilteredRows.map((r: BundleQueryRow) => r.id));

      const meetingChecks = aclFilteredRows
        .filter((r: BundleQueryRow) => r.source_kind === 'meeting_published')
        .map((r: BundleQueryRow) => ({ meetingId: r.source_id, dealId: r.deal_id, requireDealLink: r.origin !== 'mcp' }));
      const [{ visibleKeys, versionsByKey }, staleInboundIds] = await Promise.all([
        visibleMeetingPairs(ctx, meetingChecks),
        findStaleInboundBundleIds(
          ctx,
          aclFilteredRows.filter(
            (r: BundleQueryRow) =>
              r.source_kind === 'deal_inbound' && (r.status === 'pending' || !isScrubbedDyBundleItems(r.items)),
          ),
        ),
      ]);

      for (const row of rows) {
        if (!aclAllowedIds.has(row.id)) continue;
        if (row.source_kind === 'meeting_published') {
          const pairKey = `${row.source_id}:${row.deal_id}`;
          if (!visibleKeys.has(pairKey)) continue;
          if (
            row.source_version !== null &&
            versionsByKey.get(pairKey) !== row.source_version &&
            (row.status === 'pending' || !isScrubbedDyBundleItems(row.items))
          ) {
            continue;
          }
        } else if (staleInboundIds.has(row.id)) {
          continue;
        }
        visibleRows.push(row);
        if (visibleRows.length >= input.limit) break;
      }

      if (rows.length < pageSize) break;
      const last = rows[rows.length - 1]!;
      cursor = { createdAt: last.cursor_at ?? isoOf(last.created_at), id: last.id };
    }

    return zDyBundleListOutput.parse({
      bundles: visibleRows.map(toBundleView),
    });
  },
});

interface BundleApproveRow {
  id: string;
  deal_id: string;
  party_id: string;
  conversation_id: string | null;
  source_kind: DyBundleSourceKind;
  source_id: string;
  source_occurred_at: Date;
  source_version: string | null;
  context_message_ids: string[];
  origin: DyBundleOrigin;
  status: DyBundleStatus;
  items: unknown;
  expires_at: Date;
}

function resolveBundleSelection(
  row: Pick<BundleApproveRow, 'conversation_id' | 'source_kind' | 'items'>,
  input: z.infer<typeof zDyBundleApproveInput>,
) {
  const storedItems = zDyBundleItems.parse(row.items);
  const available = new Set<DyBundleItemKind>();
  if (storedItems.dealNote !== null) available.add('deal_note');
  if (storedItems.replyDraft !== null) available.add('reply_draft');
  if (storedItems.proposedTask !== null) available.add('proposed_task');

  const requested = input.applyItems ? [...new Set(input.applyItems)] : [...available];
  if (requested.length === 0) {
    throw new DomainError('BUNDLE_SELECTION_EMPTY', 422, 'Cần chọn ít nhất một hành động để áp dụng');
  }

  const effectiveNote = input.edits?.dealNote ?? storedItems.dealNote;
  const effectiveReply = input.edits?.replyDraft ?? storedItems.replyDraft;
  const effectiveTask = input.edits?.proposedTask ?? storedItems.proposedTask;

  for (const key of requested) {
    if (key === 'deal_note' && !effectiveNote) {
      throw new DomainError('BUNDLE_ITEM_MISSING', 422, 'Gợi ý không có ghi chú cơ hội để áp dụng');
    }
    if (key === 'reply_draft' && !effectiveReply) {
      throw new DomainError('BUNDLE_ITEM_MISSING', 422, 'Gợi ý không có bản nháp phản hồi để áp dụng');
    }
    if (key === 'proposed_task' && !effectiveTask) {
      throw new DomainError('BUNDLE_ITEM_MISSING', 422, 'Gợi ý không có công việc đề xuất để áp dụng');
    }
  }

  const editedReplyConvId = input.edits?.replyDraft?.conversationId ?? null;
  if (row.conversation_id !== null && editedReplyConvId !== null && editedReplyConvId !== row.conversation_id) {
    throw new DomainError('CONVERSATION_MISMATCH', 409, 'Không thể đổi hội thoại đích của bản nháp phản hồi');
  }
  if (
    row.source_kind === 'deal_inbound' &&
    storedItems.replyDraft?.conversationId &&
    storedItems.replyDraft.conversationId !== row.conversation_id
  ) {
    throw new DomainError('CONVERSATION_MISMATCH', 409, 'Hội thoại phản hồi không khớp với hội thoại nguồn');
  }
  const verifiedReplyConvId =
    row.conversation_id ?? (requested.includes('reply_draft') ? (effectiveReply?.conversationId ?? null) : null);

  return { storedItems, available, requested, effectiveNote, effectiveReply, effectiveTask, verifiedReplyConvId };
}

export const dyBundleApprove = defineCommand({
  name: 'crm.dy_bundle.approve',
  input: zDyBundleApproveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'crm.dy_bundle', id: input.bundleId }),
  handler: async (ctx, input): Promise<DyBundleApproveOutput> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp !== undefined) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên thực tế mới duyệt gói hành động');
    }

    // Unlocked pre-read to fail fast and discover target FK IDs before locking in canonical order:
    // deal -> conversation -> party (FOR SHARE) -> conversation_message -> meetings.dy_bundle (SHARED) -> dy_action_bundle -> task.
    const preRowRes = await sql<BundleApproveRow>`
      SELECT id, deal_id, party_id, conversation_id, source_kind, source_id, source_occurred_at, source_version, context_message_ids, origin, status, items, expires_at
      FROM ludy_crm.dy_action_bundle
      WHERE org_id = ${ctx.orgId}::uuid AND id = ${input.bundleId}::uuid`.execute(ctx.trx);
    const preRow = preRowRes.rows[0];
    if (!preRow) throw new DomainError('BUNDLE_NOT_FOUND', 404, 'Không tìm thấy gói hành động này');

    if (preRow.source_kind === 'deal_inbound' && !preRow.conversation_id) {
      throw new DomainError('CONVERSATION_NOT_FOUND', 404, 'Không tìm thấy hội thoại gốc của gói hành động này');
    }
    if (preRow.source_kind === 'meeting_published') {
      if (preRow.source_id === DY_BUNDLE_ERASED_SOURCE_ID && preRow.status !== 'pending') {
        throw new DomainError('BUNDLE_NOT_PENDING', 409, 'Gợi ý hành động này đã được xử lý trước đó');
      }
      const pairKey = `${preRow.source_id}:${preRow.deal_id}`;
      const { visibleKeys, versionsByKey } = await visibleMeetingPairs(ctx, [
        { meetingId: preRow.source_id, dealId: preRow.deal_id, requireDealLink: preRow.origin !== 'mcp' },
      ]);
      if (!visibleKeys.has(pairKey)) {
        throw new DomainError('MEETING_NOT_FOUND', 404, 'Không tìm thấy cuộc họp hoặc bạn không có quyền xem cuộc họp này');
      }
      if (preRow.source_version !== null && versionsByKey.get(pairKey) !== preRow.source_version) {
        throw new DomainError('CONTENT_CHANGED', 409, 'Biên bản cuộc họp đã được công bố lại hoặc thay đổi; vui lòng dùng gợi ý mới');
      }
    }
    if (preRow.status !== 'pending') {
      throw new DomainError('BUNDLE_NOT_PENDING', 409, 'Gợi ý hành động này đã được xử lý trước đó');
    }
    if (preRow.expires_at.getTime() <= ctx.now.getTime()) {
      throw new DomainError('BUNDLE_EXPIRED', 409, 'Gợi ý hành động này đã hết hạn');
    }

    const preSelection = resolveBundleSelection(preRow, input);

    const deal = await lockOpenDeal(ctx, preRow.deal_id, {
      bundlePartyId: preRow.party_id,
      notFoundMessage: 'Không tìm thấy cơ hội liên kết',
      closedMessage: 'Cơ hội này đã đóng, không thể áp dụng thêm hành động',
    });
    if (!deal.canonical_bundle_party_id || deal.canonical_bundle_party_id !== deal.canonical_party_id) {
      throw new DomainError('DEAL_PARTY_CHANGED', 409, 'Khách hàng của cơ hội đã thay đổi kể từ khi gợi ý được tạo');
    }

    const lockedConvId = resolveBundleRequiredConversationId({
      sourceKind: preRow.source_kind,
      origin: preRow.origin,
      conversationId: preRow.conversation_id,
      storedItems: preSelection.storedItems,
      requested: preSelection.requested,
      verifiedReplyConvId: preSelection.verifiedReplyConvId,
    });
    const lockedConversation =
      lockedConvId !== null
        ? await lockDealConversation(ctx, lockedConvId, { forReply: true, lockKeyShare: true })
        : null;
    await lockAndVerifyDealParties(ctx, {
      dealPartyId: deal.party_id,
      bundlePartyId: preRow.party_id,
      conversation: lockedConversation,
      requireVerifiedConversation: lockedConversation !== null,
    });
    if (preRow.source_kind === 'deal_inbound' && preRow.conversation_id) {
      await sql`SELECT pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended(${dyBundleConversationAdvisoryKey(ctx.orgId, preRow.conversation_id)}, 0))`.execute(ctx.trx);
      await verifyInboundBundleMessages(ctx, {
        conversationId: preRow.conversation_id,
        sourceId: preRow.source_id,
        contextIds: [...new Set(preRow.context_message_ids ?? [])],
        origin: preRow.origin,
        expectedVersion: preRow.source_version,
        sourceOccurredAt: isoOf(preRow.source_occurred_at),
        checkNewerSeq: true,
        newerMessageText: 'Khách hàng vừa gửi tin nhắn mới; vui lòng dùng gợi ý mới thay cho gợi ý cũ',
        changedVersionText: 'Tin nhắn khách hàng đã thay đổi; vui lòng dùng gợi ý mới thay cho gợi ý cũ',
      });
    }

    let meetingRestricted = false;
    let meetingLiveVersion: string | null = null;
    if (preRow.source_kind === 'meeting_published') {
      // Acquire SHARED advisory lock on the meeting before dy_action_bundle FOR UPDATE so approval serializes
      // cleanly against concurrent redact/delete/shred/publish/erase and matches canonical lock order.
      const { visibleKeys, restrictedKeys, versionsByKey } = await visibleMeetingPairs(
        ctx,
        [{ meetingId: preRow.source_id, dealId: preRow.deal_id, requireDealLink: preRow.origin !== 'mcp' }],
        { lockShare: true },
      );
      const pairKey = `${preRow.source_id}:${preRow.deal_id}`;
      if (!visibleKeys.has(pairKey)) {
        throw new DomainError('MEETING_NOT_FOUND', 404, 'Không tìm thấy cuộc họp hoặc bạn không có quyền xem cuộc họp này');
      }
      meetingRestricted = restrictedKeys.has(pairKey);
      meetingLiveVersion = versionsByKey.get(pairKey) ?? null;
    }

    // Lock dy_action_bundle LAST so we match conversation_erase / purge / message removal / deal_delete / meeting_copies_clear order.
    const rowRes = await sql<BundleApproveRow>`
      SELECT id, deal_id, party_id, conversation_id, source_kind, source_id, source_occurred_at, source_version, context_message_ids, origin, status, items, expires_at
      FROM ludy_crm.dy_action_bundle
      WHERE org_id = ${ctx.orgId}::uuid AND id = ${input.bundleId}::uuid
      FOR UPDATE`.execute(ctx.trx);
    const row = rowRes.rows[0];
    if (!row) throw new DomainError('BUNDLE_NOT_FOUND', 404, 'Không tìm thấy gói hành động này');
    if (row.source_kind === 'meeting_published' && row.source_id === DY_BUNDLE_ERASED_SOURCE_ID && row.status !== 'pending') {
      throw new DomainError('BUNDLE_NOT_PENDING', 409, 'Gợi ý hành động này đã được xử lý trước đó');
    }
    if (row.source_kind === 'deal_inbound' && !row.conversation_id) {
      throw new DomainError('CONVERSATION_NOT_FOUND', 404, 'Không tìm thấy hội thoại gốc của gói hành động này');
    }
    if (
      row.deal_id !== preRow.deal_id ||
      row.party_id !== preRow.party_id ||
      row.conversation_id !== preRow.conversation_id ||
      row.source_kind !== preRow.source_kind ||
      row.source_id !== preRow.source_id
    ) {
      throw new DomainError('CONVERSATION_NOT_FOUND', 404, 'Hội thoại gốc của gói hành động đã thay đổi');
    }
    if (row.source_kind === 'meeting_published' && row.source_version !== null && meetingLiveVersion !== row.source_version) {
      throw new DomainError('CONTENT_CHANGED', 409, 'Biên bản cuộc họp đã được công bố lại hoặc thay đổi; vui lòng dùng gợi ý mới');
    }
    if (row.status !== 'pending') {
      throw new DomainError('BUNDLE_NOT_PENDING', 409, 'Gợi ý hành động này đã được xử lý trước đó');
    }
    if (row.expires_at.getTime() <= ctx.now.getTime()) {
      throw new DomainError('BUNDLE_EXPIRED', 409, 'Gợi ý hành động này đã hết hạn');
    }

    const { storedItems, available, requested, effectiveNote, effectiveReply, effectiveTask, verifiedReplyConvId } =
      resolveBundleSelection(row, input);
    const postLockConvId = resolveBundleRequiredConversationId({
      sourceKind: row.source_kind,
      origin: row.origin,
      conversationId: row.conversation_id,
      storedItems,
      requested,
      verifiedReplyConvId,
    });
    if (postLockConvId !== lockedConvId) {
      throw new DomainError('CONVERSATION_MISMATCH', 409, 'Hội thoại phản hồi đã thay đổi khi đang xử lý');
    }

    const editedBeforeApprove =
      (requested.includes('deal_note') &&
        input.edits?.dealNote !== undefined &&
        JSON.stringify(input.edits.dealNote) !== JSON.stringify(storedItems.dealNote)) ||
      (requested.includes('reply_draft') &&
        input.edits?.replyDraft !== undefined &&
        JSON.stringify(input.edits.replyDraft) !== JSON.stringify(storedItems.replyDraft)) ||
      (requested.includes('proposed_task') &&
        input.edits?.proposedTask !== undefined &&
        JSON.stringify(input.edits.proposedTask) !== JSON.stringify(storedItems.proposedTask));

    const taskSourceType = row.source_kind === 'meeting_published' ? 'meetings.meeting' : 'kernel.conversation';
    const taskSourceId = row.source_kind === 'meeting_published' ? row.source_id : (row.conversation_id ?? row.source_id);
    const positionId = input.assigneePositionId ?? null;
    // Direct/email conversations are gated by kernel.conversation.direct.read + channel_access, and non-'org' meetings
    // are restricted to attendees. Since ludy_kernel.task is org-wide, withhold source-derived text on restricted sources.
    const conversationRestricted = row.source_kind === 'deal_inbound';

    let dealNoteTaskId: string | null = null;
    let proposedTaskId: string | null = null;
    let remindersClosed = 0;
    let replyDraft: DyReplyDraftItem | null = null;

    if (requested.includes('deal_note') && effectiveNote) {
      const noteTitleFromMeeting =
        !conversationRestricted &&
        !meetingRestricted &&
        taskSourceType === 'meetings.meeting' &&
        effectiveNote.nextStep !== null;
      const noteTaskTitle = conversationRestricted
        ? RESTRICTED_NOTE_TASK_TITLE
        : meetingRestricted
          ? RESTRICTED_MEETING_TASK_TITLE
          : (effectiveNote.nextStep ?? NOTE_ONLY_TITLE);
      const noteTaskDesc = conversationRestricted || meetingRestricted ? null : effectiveNote.summary;
      const created = await ctx.run<{ taskId: string }>('kernel.task.create_from_source', {
        sourceType: taskSourceType,
        sourceId: taskSourceId,
        title: noteTaskTitle,
        description: noteTaskDesc,
        ...(noteTitleFromMeeting ? { titleFromSource: true } : {}),
        positionId,
        due: dueIsoOf(effectiveNote.dueOn),
      });
      dealNoteTaskId = created.taskId;
      // Activity log keeps fixed summary only (never raw AI/customer free text).
      await ctx.activity('kernel.party', deal.party_id, DEAL_UPDATE_ACTIVITY_KIND, DEAL_NOTE_ACTIVITY_SUMMARY);
      remindersClosed = await closeNextSteps(ctx, deal.id, 'deal_edited', ['no_activity', 'past_close']);
    }

    if (requested.includes('proposed_task') && effectiveTask) {
      const taskTitleFromMeeting =
        !conversationRestricted && !meetingRestricted && taskSourceType === 'meetings.meeting';
      const proposedTitle = conversationRestricted
        ? RESTRICTED_PROPOSED_TASK_TITLE
        : meetingRestricted
          ? RESTRICTED_MEETING_PROPOSED_TITLE
          : effectiveTask.title;
      const proposedDesc = conversationRestricted || meetingRestricted ? null : effectiveTask.description;
      const created = await ctx.run<{ taskId: string }>('kernel.task.create_from_source', {
        sourceType: taskSourceType,
        sourceId: taskSourceId,
        title: proposedTitle,
        description: proposedDesc,
        ...(taskTitleFromMeeting ? { titleFromSource: true } : {}),
        positionId,
        due: dueIsoOf(effectiveTask.dueOn),
      });
      proposedTaskId = created.taskId;
    }

    if (requested.includes('reply_draft') && effectiveReply) {
      // Strictly hand draft back to human composer bound to verified source thread; NEVER auto-send email/message.
      replyDraft = {
        subject: effectiveReply.subject,
        body: effectiveReply.body,
        conversationId: verifiedReplyConvId,
      };
    }

    const nextStatus: DyBundleStatus = [...available].every((k) => requested.includes(k))
      ? 'applied'
      : 'partially_applied';

    if (
      requested.includes('reply_draft') &&
      storedItems.replyDraft !== null &&
      effectiveReply !== null &&
      effectiveReply.body !== storedItems.replyDraft.body
    ) {
      await recordRepStyleEditDelta(ctx, ctx.actor.userId, storedItems.replyDraft.body, effectiveReply.body);
    }

    await sql`
      UPDATE ludy_crm.dy_action_bundle
         SET status = ${nextStatus},
             applied_items = ${requested}::text[],
             edited_before_approve = ${editedBeforeApprove},
             decided_by = ${ctx.actor.userId}::uuid,
             decided_at = ${ctx.now},
             updated_at = ${ctx.now}
       WHERE org_id = ${ctx.orgId}::uuid AND id = ${row.id}::uuid`.execute(ctx.trx);

    const view = await fetchBundleViewById(ctx, row.id);
    if (!view) throw new DomainError('BUNDLE_NOT_FOUND', 500, 'Không đọc lại được gói hành động sau khi duyệt');

    ctx.audit({
      bundleId: row.id,
      dealId: deal.id,
      nextStatus,
      appliedItems: requested,
      editedBeforeApprove,
      dealNoteTaskId,
      proposedTaskId,
      remindersClosed,
    });

    return zDyBundleApproveOutput.parse({
      bundle: view,
      dealNoteTaskId,
      proposedTaskId,
      remindersClosed,
      replyDraft,
    });
  },
});

export const dyBundleDismiss = defineCommand({
  name: 'crm.dy_bundle.dismiss',
  input: zDyBundleDismissInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'crm.dy_bundle', id: input.bundleId }),
  handler: async (ctx, input): Promise<DyBundleDismissOutput> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp !== undefined) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên thực tế mới bỏ qua gói hành động');
    }

    // Unlocked pre-read before acquiring canonical source locks -> dy_action_bundle FOR UPDATE.
    const preRes = await sql<{
      id: string;
      deal_id: string;
      conversation_id: string | null;
      source_kind: DyBundleSourceKind;
      source_id: string;
      source_occurred_at: Date;
      source_version: string | null;
      context_message_ids: string[];
      origin: DyBundleOrigin;
      status: DyBundleStatus;
      items: unknown;
    }>`
      SELECT id, deal_id, conversation_id, source_kind, source_id, source_occurred_at, source_version, context_message_ids, origin, status, items
      FROM ludy_crm.dy_action_bundle
      WHERE org_id = ${ctx.orgId}::uuid AND id = ${input.bundleId}::uuid`.execute(ctx.trx);
    const preRow = preRes.rows[0];
    if (!preRow) throw new DomainError('BUNDLE_NOT_FOUND', 404, 'Không tìm thấy gói hành động này');

    let meetingLiveVersion: string | null = null;
    if (preRow.source_kind === 'deal_inbound') {
      if (!preRow.conversation_id) {
        throw new DomainError('CONVERSATION_NOT_FOUND', 404, 'Không tìm thấy hội thoại gốc của gói hành động này');
      }
      const visibleConv = await ctx.trx
        .selectFrom('ludy_kernel.conversation')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', preRow.conversation_id)
        .executeTakeFirst();
      if (!visibleConv) {
        throw new DomainError('CONVERSATION_NOT_FOUND', 404, 'Không tìm thấy hoặc bạn không có quyền xem hội thoại này');
      }
      if (preRow.status !== 'pending') {
        throw new DomainError('BUNDLE_NOT_PENDING', 409, 'Gợi ý hành động này đã được xử lý trước đó');
      }
      await sql`SELECT pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended(${dyBundleConversationAdvisoryKey(ctx.orgId, preRow.conversation_id)}, 0))`.execute(ctx.trx);
      await verifyInboundBundleMessages(ctx, {
        conversationId: preRow.conversation_id,
        sourceId: preRow.source_id,
        contextIds: [...new Set(preRow.context_message_ids ?? [])],
        origin: preRow.origin,
        expectedVersion: preRow.source_version,
        sourceOccurredAt: isoOf(preRow.source_occurred_at),
        checkNewerSeq: false,
        newerMessageText: 'Khách hàng vừa gửi tin nhắn mới; vui lòng dùng gợi ý mới thay cho gợi ý cũ',
        changedVersionText: 'Tin nhắn khách hàng đã thay đổi; không thể trả về gợi ý cũ',
      });
    } else if (preRow.source_kind === 'meeting_published') {
      if (preRow.source_id === DY_BUNDLE_ERASED_SOURCE_ID && preRow.status !== 'pending') {
        throw new DomainError('BUNDLE_NOT_PENDING', 409, 'Gợi ý hành động này đã được xử lý trước đó');
      }
      const preItems = zDyBundleItems.parse(preRow.items);
      const dismissConvId = preRow.conversation_id ?? preItems.replyDraft?.conversationId ?? null;
      if (dismissConvId && meetingBundleNeedsConversationAcl(preRow.origin, preItems)) {
        const visibleConv = await ctx.trx
          .selectFrom('ludy_kernel.conversation')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', dismissConvId)
          .executeTakeFirst();
        if (!visibleConv) {
          throw new DomainError('CONVERSATION_NOT_FOUND', 404, 'Không tìm thấy hoặc bạn không có quyền xem hội thoại này');
        }
      }
      const { visibleKeys, versionsByKey } = await visibleMeetingPairs(
        ctx,
        [{ meetingId: preRow.source_id, dealId: preRow.deal_id, requireDealLink: preRow.origin !== 'mcp' }],
        { lockShare: true },
      );
      const pairKey = `${preRow.source_id}:${preRow.deal_id}`;
      if (!visibleKeys.has(pairKey)) {
        throw new DomainError('MEETING_NOT_FOUND', 404, 'Không tìm thấy cuộc họp hoặc bạn không có quyền xem cuộc họp này');
      }
      if (preRow.status !== 'pending') {
        throw new DomainError('BUNDLE_NOT_PENDING', 409, 'Gợi ý hành động này đã được xử lý trước đó');
      }
      meetingLiveVersion = versionsByKey.get(pairKey) ?? null;
      if (preRow.source_version !== null && meetingLiveVersion !== preRow.source_version) {
        throw new DomainError('CONTENT_CHANGED', 409, 'Biên bản cuộc họp đã được công bố lại hoặc thay đổi; vui lòng dùng gợi ý mới');
      }
    } else if (preRow.status !== 'pending') {
      throw new DomainError('BUNDLE_NOT_PENDING', 409, 'Gợi ý hành động này đã được xử lý trước đó');
    }

    const rowRes = await sql<{
      id: string;
      deal_id: string;
      conversation_id: string | null;
      source_kind: DyBundleSourceKind;
      source_id: string;
      source_version: string | null;
      origin: DyBundleOrigin;
      status: DyBundleStatus;
    }>`
      SELECT id, deal_id, conversation_id, source_kind, source_id, source_version, origin, status
      FROM ludy_crm.dy_action_bundle
      WHERE org_id = ${ctx.orgId}::uuid AND id = ${input.bundleId}::uuid
      FOR UPDATE`.execute(ctx.trx);
    const row = rowRes.rows[0];
    if (!row) throw new DomainError('BUNDLE_NOT_FOUND', 404, 'Không tìm thấy gói hành động này');
    if (row.source_kind === 'meeting_published' && row.source_id === DY_BUNDLE_ERASED_SOURCE_ID && row.status !== 'pending') {
      throw new DomainError('BUNDLE_NOT_PENDING', 409, 'Gợi ý hành động này đã được xử lý trước đó');
    }
    if (
      row.deal_id !== preRow.deal_id ||
      row.conversation_id !== preRow.conversation_id ||
      row.source_kind !== preRow.source_kind ||
      row.source_id !== preRow.source_id ||
      row.source_version !== preRow.source_version
    ) {
      throw new DomainError('CONTENT_CHANGED', 409, 'Nguồn của gợi ý hành động đã thay đổi; vui lòng tải lại');
    }
    if (row.source_kind === 'meeting_published' && row.source_version !== null && meetingLiveVersion !== row.source_version) {
      throw new DomainError('CONTENT_CHANGED', 409, 'Biên bản cuộc họp đã được công bố lại hoặc thay đổi; vui lòng dùng gợi ý mới');
    }
    if (row.status !== 'pending') {
      throw new DomainError('BUNDLE_NOT_PENDING', 409, 'Gợi ý hành động này đã được xử lý trước đó');
    }

    await sql`
      UPDATE ludy_crm.dy_action_bundle
         SET status = 'dismissed',
             decided_by = ${ctx.actor.userId}::uuid,
             decided_at = ${ctx.now},
             updated_at = ${ctx.now}
       WHERE org_id = ${ctx.orgId}::uuid AND id = ${row.id}::uuid`.execute(ctx.trx);

    const view = await fetchBundleViewById(ctx, row.id);
    if (!view) throw new DomainError('BUNDLE_NOT_FOUND', 500, 'Không đọc lại được gói hành động sau khi bỏ qua');

    ctx.audit({ bundleId: row.id, dealId: row.deal_id, status: 'dismissed' });
    return zDyBundleDismissOutput.parse({ bundle: view });
  },
});

export const dyBundleInvalidateRepublished = defineCommand({
  name: 'crm.dy_bundle.invalidate_republished',
  input: z.strictObject({
    meetingId: zId,
    currentVersion: z.string().trim().min(1).max(128),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ invalidated: number }> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới thu hồi gói hành động cũ của cuộc họp');
    }
    if (!ctx.installed('meetings') || (ctx.appEnabled && !(await ctx.appEnabled('meetings')))) {
      return { invalidated: 0 };
    }
    // Re-read & SHARED-lock current published meeting version in the same transaction before selecting rows
    // so a stale eval worker carrying an older currentVersion never scrubs newly-staged valid V+1 MCP bundles.
    const freshRes = await ctx.query<DyBundleMeetingSource | null>('meetings.dy_bundle.source', {
      meetingId: input.meetingId,
    });
    const fresh = freshRes.status === 'ok' ? freshRes.value : null;
    if (!fresh) return { invalidated: 0 };
    const liveVersion = fresh.minutesVersion;

    const { rows: targetRows } = await sql<{ id: string }>`
      SELECT id
      FROM ludy_crm.dy_action_bundle
      WHERE org_id = ${ctx.orgId}::uuid
        AND source_kind = 'meeting_published'
        AND source_id = ${input.meetingId}::uuid
        AND source_version IS DISTINCT FROM ${liveVersion}
        AND (status = 'pending' OR items IS DISTINCT FROM ${DY_BUNDLE_SENTINEL_ITEMS_JSON}::jsonb)
      ORDER BY id
      FOR UPDATE`.execute(ctx.trx);
    if (targetRows.length === 0) return { invalidated: 0 };
    const targetIds = targetRows.map((r) => r.id);
    await sql`
      UPDATE ludy_crm.dy_action_bundle
         SET items = ${DY_BUNDLE_SENTINEL_ITEMS_JSON}::jsonb,
             status = CASE WHEN status = 'pending' THEN 'dismissed' ELSE status END,
             decided_at = CASE WHEN status = 'pending' AND decided_at IS NULL THEN ${ctx.now} ELSE decided_at END,
             updated_at = ${ctx.now}
       WHERE org_id = ${ctx.orgId}::uuid
         AND id = ANY(${targetIds}::uuid[])`.execute(ctx.trx);
    ctx.audit({ meetingId: input.meetingId, currentVersion: liveVersion, invalidated: targetIds.length });
    return { invalidated: targetIds.length };
  },
});

export const dyBundleExpire = defineCommand({
  name: 'crm.dy_bundle.expire',
  input: z.strictObject({}),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx): Promise<{ expired: number }> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới đóng gói hành động quá hạn');
    }
    const { rows } = await sql<{ id: string }>`
      UPDATE ludy_crm.dy_action_bundle
         SET status = 'expired',
             updated_at = ${ctx.now}
       WHERE org_id = ${ctx.orgId}::uuid
         AND status = 'pending'
         AND expires_at <= ${ctx.now}
       RETURNING id`.execute(ctx.trx);
    if (rows.length > 0) ctx.audit({ expired: rows.length });
    return { expired: rows.length };
  },
});

export const dyBundleCommands = [dyBundleStage, dyBundleQueueGenerate, dyBundleApprove, dyBundleDismiss, dyBundleInvalidateRepublished, dyBundleExpire];
export const dyBundleQueries = [dyBundleList];
