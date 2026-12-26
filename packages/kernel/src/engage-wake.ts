// SPDX-License-Identifier: AGPL-3.0-only
// The inbox's side of Engage's wake rules (#3862, E3 of epic #3857; contract in packages/kernel-contract/src/engage-wake.ts). Three small pieces, none calls a model:
//   - kernel.conversation.wake_rules / wake_rules_set: the org's N (hours a customer waits before a thread counts as unanswered, hours before a reply window closes, days a quote waits), set in Settings;
//   - kernel.wake.conversations: the one read the wake sweep runs as an AI coworker's grant (in its sealed context) and Home runs as the member. It answers, for the four conversation rules, the ids of the threads
//     and an instant each, and nothing else: never a message, a name, a subject or a link. Who reads which thread is the inbox's own rule (row-level security on the thread and its messages), so a member's Home
//     lists only what they could open, and a grant's context lists what it may read (a company grant: every thread);
//   - kernel.wake.today: Home's lines for the rules, so the rules show with no agent connected. A viewer cannot answer, so reads none; a member sees the threads waiting for them (unassigned, or assigned to them),
//     as the inbox's own "Hôm nay cần bạn" item does.
// "Unanswered" is the inbox's own state (see conversation-signals.ts): status `new`, and the wait counts from the oldest customer message after the last message of the org's. The instant is when Ludy stored the
// message, never the sender's clock. A message the customer removed or the org hid does not wait.
import { sql, type RawBuilder } from 'kysely';
import { z } from 'zod';
import {
  ENGAGE_WAKE_DEFAULTS,
  ENGAGE_WAKE_LOOKBACK_DAYS,
  ENGAGE_WAKE_FRESH_HOURS,
  ENGAGE_WAKE_READ_NAMES,
  ENGAGE_WAKE_ROWS_MAX,
  AD_PROVIDERS,
  ENGAGE_WAKE_CHANNEL_STATUSES,
  OTHER_MODULE_PROVIDER_PREFIXES,
  WAKE_READ_FAULT_NOTICE_MIN,
  WAKE_READ_FAULT_STALE_HOURS,
  likePattern,
  wakeReadCoworkerOf,
  zEngageWakeChannels,
  zEngageWakeCommentLeads,
  zEngageWakeContactShares,
  zEngageWakeLeads,
  zEngageWakeOffsetInput,
  zEngageWakeReadName,
  zEngageWakeConversations,
  zEngageWakeConversationsInput,
  zEngageWakeRules,
  zTodayItems,
  type EngageWakeChannels,
  type EngageWakeCommentLeads,
  type EngageWakeContactShares,
  type EngageWakeLeads,
  type EngageWakeConversations,
  type EngageWakeReadFault,
  type EngageWakeReadName,
  type EngageWakeRulesView,
  type TodayItem,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const ADMINS: readonly MemberRole[] = ['owner', 'admin'];
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

// ---------------------------------------------------------------------------------------------------------------------
// The org's N
// ---------------------------------------------------------------------------------------------------------------------

const zStoredWakeReadFault = z.strictObject({
  kind: z.enum(['refused', 'parse']),
  code: z.string().min(1).max(64).regex(/^[A-Za-z0-9_.-]+$/),
  count: z.number().int().min(1).max(1_000_000),
  firstAt: z.iso.datetime({ offset: true }),
  lastAt: z.iso.datetime({ offset: true }),
});
type StoredWakeReadFault = z.infer<typeof zStoredWakeReadFault>;

function parseStoredWakeReadFaults(raw: unknown): Partial<Record<EngageWakeReadName, StoredWakeReadFault>> {
  const obj = typeof raw === 'string' ? (JSON.parse(raw) as unknown) : raw;
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const out: Partial<Record<EngageWakeReadName, StoredWakeReadFault>> = {};
  for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
    const read = zEngageWakeReadName.safeParse(key);
    const parsed = zStoredWakeReadFault.safeParse(value);
    if (read.success && parsed.success) out[read.data] = parsed.data;
  }
  return out;
}

function visibleWakeReadFaults(raw: unknown, nowMs: number = Date.now()): EngageWakeReadFault[] {
  const stored = parseStoredWakeReadFaults(raw);
  const cutoffMs = nowMs - WAKE_READ_FAULT_STALE_HOURS * HOUR_MS;
  const out: EngageWakeReadFault[] = [];
  for (const read of ENGAGE_WAKE_READ_NAMES) {
    const entry = stored[read];
    if (!entry || entry.count < WAKE_READ_FAULT_NOTICE_MIN) continue;
    const lastMs = Date.parse(entry.lastAt);
    if (!Number.isFinite(lastMs) || lastMs < cutoffMs) continue;
    out.push({
      read,
      coworker: wakeReadCoworkerOf(read),
      kind: entry.kind,
      count: entry.count,
      lastAt: entry.lastAt,
    });
  }
  return out;
}

export async function wakeRulesOf(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  opts: { includeReadFaults?: boolean } = {},
): Promise<EngageWakeRulesView> {
  const row = await ctx.trx
    .selectFrom('ludy_kernel.conversation_setting')
    .select(['wake_unanswered_hours', 'wake_reply_window_hours', 'wake_quote_days', 'wake_read_faults'])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  const readFaults = opts.includeReadFaults && row ? visibleWakeReadFaults(row.wake_read_faults) : [];
  const faultField = readFaults.length > 0 ? { readFaults } : {};
  if (!row) return { ...ENGAGE_WAKE_DEFAULTS, isDefault: true, ...faultField };
  const view = { unansweredHours: row.wake_unanswered_hours, replyWindowHours: row.wake_reply_window_hours, quoteDays: row.wake_quote_days };
  const same = view.unansweredHours === ENGAGE_WAKE_DEFAULTS.unansweredHours && view.replyWindowHours === ENGAGE_WAKE_DEFAULTS.replyWindowHours && view.quoteDays === ENGAGE_WAKE_DEFAULTS.quoteDays;
  return { ...view, isDefault: same, ...faultField };
}

export const conversationWakeRules = defineQuery({
  name: 'kernel.conversation.wake_rules',
  input: z.strictObject({}),
  access: ALL,
  handler: async (ctx): Promise<EngageWakeRulesView> =>
    wakeRulesOf(ctx, { includeReadFaults: ctx.role === 'owner' || ctx.role === 'admin' }),
});

// Owners and admins set the three N. They only move the lines at which a coworker is called in and Home shows a rule, so the command is R1; the row is the one the retention and the auto draft live in.
export const conversationWakeRulesSet = defineCommand({
  name: 'kernel.conversation.wake_rules_set',
  input: zEngageWakeRules,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  handler: async (ctx, input): Promise<EngageWakeRulesView> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp) throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
    const me = ctx.actor.userId;
    const values = { wake_unanswered_hours: input.unansweredHours, wake_reply_window_hours: input.replyWindowHours, wake_quote_days: input.quoteDays };
    await ctx.trx
      .insertInto('ludy_kernel.conversation_setting')
      .values({ org_id: ctx.orgId, ...values, set_by: me })
      .onConflict((oc) => oc.column('org_id').doUpdateSet({ ...values, set_by: me, updated_at: ctx.now }))
      .execute();
    ctx.audit({ unansweredHours: input.unansweredHours, replyWindowHours: input.replyWindowHours, quoteDays: input.quoteDays });
    return wakeRulesOf(ctx, { includeReadFaults: true });
  },
});

const zWakeReadFaultsRecordInput = z.strictObject({
  failed: z
    .array(
      z.strictObject({
        read: zEngageWakeReadName,
        kind: z.enum(['refused', 'parse']),
        code: z.string().min(1).max(64).regex(/^[A-Za-z0-9_.-]+$/),
      }),
    )
    .max(ENGAGE_WAKE_READ_NAMES.length),
  succeeded: z.array(zEngageWakeReadName).max(ENGAGE_WAKE_READ_NAMES.length),
});

// Persists per-org Engage/Social/Ads wake read faults on conversation_setting.wake_read_faults (#8428) so the wake
// settings screen shows when a read keeps failing, even when the worker and API run in separate processes.
// Stores only closed read names, error codes, counts, and timestamps (zero PII or field values). No-ops with zero writes when healthy.
const conversationWakeReadFaultsRecord = defineCommand({
  name: 'kernel.conversation.wake_read_faults_record',
  input: zWakeReadFaultsRecordInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ changed: boolean; activeCount: number }> => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới thực hiện được việc này');
    const row = await ctx.trx
      .selectFrom('ludy_kernel.conversation_setting')
      .select(['wake_read_faults'])
      .where('org_id', '=', ctx.orgId)
      .forUpdate()
      .executeTakeFirst();
    const current = row ? parseStoredWakeReadFaults(row.wake_read_faults) : {};
    const next: Partial<Record<EngageWakeReadName, StoredWakeReadFault>> = { ...current };
    const nowIso = ctx.now.toISOString();
    let changed = false;

    const failedSet = new Set<EngageWakeReadName>();
    for (const item of input.failed) {
      failedSet.add(item.read);
      const prev = next[item.read];
      next[item.read] = {
        kind: item.kind,
        code: item.code,
        count: Math.min((prev?.count ?? 0) + 1, 1_000_000),
        firstAt: prev?.firstAt ?? nowIso,
        lastAt: nowIso,
      };
      changed = true;
    }
    for (const read of input.succeeded) {
      if (failedSet.has(read)) continue;
      if (next[read] !== undefined) {
        delete next[read];
        changed = true;
      }
    }
    // Prune entries older than the stale display window when writing so the JSONB object stays compact.
    const cutoffMs = ctx.now.getTime() - WAKE_READ_FAULT_STALE_HOURS * HOUR_MS;
    for (const read of ENGAGE_WAKE_READ_NAMES) {
      const entry = next[read];
      if (entry && Date.parse(entry.lastAt) < cutoffMs) {
        delete next[read];
        changed = true;
      }
    }

    const activeCount = Object.keys(next).length;
    if (!changed) return { changed: false, activeCount };

    const serialized = JSON.stringify(next);
    await ctx.trx
      .insertInto('ludy_kernel.conversation_setting')
      .values({ org_id: ctx.orgId, set_by: null, wake_read_faults: serialized })
      .onConflict((oc) => oc.column('org_id').doUpdateSet({ wake_read_faults: serialized, updated_at: ctx.now }))
      .execute();
    ctx.audit({ failedReads: [...failedSet], activeCount });
    return { changed: true, activeCount };
  },
});

// ---------------------------------------------------------------------------------------------------------------------
// The conversation rules
// ---------------------------------------------------------------------------------------------------------------------

interface ThreadRow {
  id: string;
  kind: 'direct' | 'email' | 'comment_thread';
  at: Date;
}

// The new threads of an org a wake rule can look at: the ones whose last customer message is at or after `from`, and the ones with no recorded customer message time. Two branches that cannot overlap,
// each a range on (org_id, last_inbound_at) of the partial index conversation_wake_inbound_idx (status = 'new'); the columns are the ones the rules ask of a thread.
export function wakeCandidateThreads(orgId: string, from: Date): RawBuilder<unknown> {
  return sql`(
    SELECT t.id, t.org_id, t.kind, t.assignee_user_id, t.external_post_id, t.channel_connection_id
    FROM ludy_kernel.conversation t WHERE t.org_id = ${orgId}::uuid AND t.status = 'new' AND t.last_inbound_at >= ${from}::timestamptz
    UNION ALL
    SELECT t.id, t.org_id, t.kind, t.assignee_user_id, t.external_post_id, t.channel_connection_id
    FROM ludy_kernel.conversation t WHERE t.org_id = ${orgId}::uuid AND t.status = 'new' AND t.last_inbound_at IS NULL
  )`;
}

export const wakeConversations = defineQuery({
  name: 'kernel.wake.conversations',
  input: zEngageWakeConversationsInput,
  access: ALL,
  // Read by the wake sweep as a company grant's own sealed context (the database says which threads it may read), and by Home as the member.
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<EngageWakeConversations> => {
    const empty: EngageWakeConversations = { newInbound: [], unanswered: [], replyWindow: [], comments: [], reviews: [] };
    // A person's own session, or a grant's sealed context: nothing else (no agent, no system).
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
    const grant = ctx.actor.mcp !== undefined;
    // A company grant's alone (the wake-up of a member-bound grant is for signals of its member, never a line's event): the sealed member context would give only what its member may read, but the rules are
    // the org's, so a member-bound grant is refused rather than given a share the rule was not written for.
    if (ctx.actor.mcp?.kind === 'member') throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty mới dùng được truy vấn này');
    if (!grant && ctx.role === 'viewer') return empty;
    const me = grant ? null : ctx.actor.userId;
    const now = new Date();
    const lookback = new Date(now.getTime() - ENGAGE_WAKE_LOOKBACK_DAYS * DAY_MS);
    const freshFrom = new Date(now.getTime() - ENGAGE_WAKE_FRESH_HOURS * HOUR_MS);
    const waitedUntil = new Date(now.getTime() - input.unansweredHours * HOUR_MS);
    const windowEnd = new Date(now.getTime() + input.replyWindowHours * HOUR_MS);
    const mine = me === null ? sql`` : sql`AND (c.assignee_user_id IS NULL OR c.assignee_user_id = ${me}::uuid)`;
    // One rule at a time, each with its own eligibility, order and bound, so threads that do not qualify for a rule can never crowd out the ones that do; a page is ENGAGE_WAKE_ROWS_MAX rows from `offset`.
    // `since` is the oldest customer message after the last message of the org's; a message the customer removed or the org hid does not wait. The cut on last_inbound_at is cheap and safe (a wait that began
    // after the lookback means the last customer message is after it too, with a day of slack for the platform's clock). It is read off conversation_wake_inbound_idx as two disjoint branches (a thread
    // with an inbound time from the cut on, and a thread with none), so no OR hides the column from the index and the lateral read runs only for the threads that can qualify (#8202).
    const waiting = (extra: RawBuilder<unknown>, order: RawBuilder<unknown>, since: Date) => sql<ThreadRow>`
      SELECT c.id, c.kind, w.since AS at
      FROM ${wakeCandidateThreads(ctx.orgId, new Date(since.getTime() - DAY_MS))} c
      CROSS JOIN LATERAL (
        SELECT pg_catalog.min(m.received_at) AS since
        FROM ludy_kernel.conversation_message m
        WHERE m.org_id = c.org_id AND m.conversation_id = c.id AND m.direction = 'in'
          AND m.platform_removed_at IS NULL AND m.hidden_at IS NULL
          AND m.seq > COALESCE((SELECT pg_catalog.max(o.seq) FROM ludy_kernel.conversation_message o
                                WHERE o.org_id = c.org_id AND o.conversation_id = c.id AND o.direction = 'out' AND NOT o.is_auto_reply), 0)
      ) w
      WHERE w.since IS NOT NULL
        ${extra} ${mine}
      ORDER BY ${order}
      LIMIT ${ENGAGE_WAKE_ROWS_MAX} OFFSET ${input.offset}`.execute(ctx.trx);
    const unanswered = await waiting(sql`AND c.kind IN ('direct', 'email') AND w.since <= ${waitedUntil}::timestamptz AND w.since >= ${lookback}::timestamptz`, sql`w.since DESC, c.id`, lookback);
    const newInbound = await waiting(
      sql`AND c.kind IN ('direct', 'email') AND w.since >= ${freshFrom}::timestamptz
          AND NOT EXISTS (SELECT 1 FROM ludy_kernel.conversation_message o WHERE o.org_id = c.org_id AND o.conversation_id = c.id AND o.direction = 'out' AND NOT o.is_auto_reply)`,
      sql`w.since DESC, c.id`,
      freshFrom,
    );
    const comments = await waiting(sql`AND c.kind = 'comment_thread' AND c.external_post_id IS NOT NULL AND w.since >= ${freshFrom}::timestamptz`, sql`w.since DESC, c.id`, freshFrom);
    // Google Maps reviews on a connected Google Business Profile location (#6827): public review threads with no Social post, unanswered in the last day.
    const reviews = await waiting(
      sql`AND c.kind = 'comment_thread' AND c.external_post_id IS NULL
          AND EXISTS (SELECT 1 FROM ludy_kernel.channel_connection cc WHERE cc.org_id = c.org_id AND cc.id = c.channel_connection_id AND cc.provider = 'google_business')
          AND w.since >= ${freshFrom}::timestamptz
          AND NOT EXISTS (SELECT 1 FROM ludy_kernel.conversation_message o WHERE o.org_id = c.org_id AND o.conversation_id = c.id AND o.direction = 'out')`,
      sql`w.since DESC, c.id`,
      freshFrom,
    );
    // The reply windows are chosen on their own, soonest first: a thread with a few minutes left is never hidden behind a longer inbox.
    const closing = await sql<{ id: string; reply_window_until: Date }>`
      SELECT c.id, c.reply_window_until
      FROM ludy_kernel.conversation c
      WHERE c.org_id = ${ctx.orgId}::uuid AND c.status = 'new' AND c.reply_window_until > ${now}::timestamptz AND c.reply_window_until <= ${windowEnd}::timestamptz
        AND EXISTS (SELECT 1 FROM ludy_kernel.conversation_message m WHERE m.org_id = c.org_id AND m.conversation_id = c.id AND m.direction = 'in' AND m.platform_removed_at IS NULL AND m.hidden_at IS NULL
                    AND m.seq > COALESCE((SELECT pg_catalog.max(o.seq) FROM ludy_kernel.conversation_message o WHERE o.org_id = c.org_id AND o.conversation_id = c.id AND o.direction = 'out' AND NOT o.is_auto_reply), 0))
        ${mine}
      ORDER BY c.reply_window_until, c.id
      LIMIT ${ENGAGE_WAKE_ROWS_MAX} OFFSET ${input.offset}`.execute(ctx.trx);
    // The answer is held to the contract before it leaves: ids, a kind and instants, and nothing else.
    return zEngageWakeConversations.parse({
      newInbound: newInbound.rows.map((r) => ({ id: r.id, kind: r.kind, since: r.at.toISOString() })),
      unanswered: unanswered.rows.map((r) => ({ id: r.id, kind: r.kind, since: r.at.toISOString() })),
      replyWindow: closing.rows.map((r) => ({ id: r.id, closesAt: r.reply_window_until.toISOString() })),
      comments: comments.rows.map((r) => ({ id: r.id, since: r.at.toISOString() })),
      reviews: reviews.rows.map((r) => ({ id: r.id, since: r.at.toISOString() })),
    });
  },
});

// ---------------------------------------------------------------------------------------------------------------------
// Home
// ---------------------------------------------------------------------------------------------------------------------

const INBOX = '/social/inbox?status=new';

// The rules as Home lines (message keys with numbers, a path inside the org; no text). Quotes, bookings and the ad flags show on Home through the CRM's and Ads' own reads (crm.today, ads.today), which use the same
// rules; a new inbound conversation is in the inbox's own "waiting for you" item (kernel.conversation.today).
export const wakeToday = defineQuery({
  name: 'kernel.wake.today',
  input: z.strictObject({}),
  access: ALL,
  handler: async (ctx): Promise<TodayItem[]> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp || ctx.role === 'viewer') return [];
    const rules = await wakeRulesOf(ctx);
    const answer = await ctx.query<EngageWakeConversations>('kernel.wake.conversations', { unansweredHours: rules.unansweredHours, replyWindowHours: rules.replyWindowHours });
    if (answer.status !== 'ok') return [];
    const read = zEngageWakeConversations.safeParse(answer.value);
    if (!read.success) return [];
    const items: TodayItem[] = [];
    // A read gives one page of at most ENGAGE_WAKE_ROWS_MAX ids per rule, so a full list is a lower bound: the line says "100+" (the `plus` param) rather than a number that reads as exact.
    const plusOf = (list: readonly unknown[]): string => (list.length >= ENGAGE_WAKE_ROWS_MAX ? '+' : '');
    if (read.data.unanswered.length > 0) {
      items.push({ kind: 'message', app: 'conversations', id: 'wake:unanswered', title: { key: 'wake.unanswered', params: { count: read.data.unanswered.length, plus: plusOf(read.data.unanswered), hours: rules.unansweredHours } }, count: read.data.unanswered.length, severity: 'warn', href: INBOX });
    }
    const closing = read.data.replyWindow;
    if (closing.length > 0) {
      items.push({
        kind: 'deadline',
        app: 'conversations',
        id: 'wake:reply-window',
        title: { key: 'wake.replyWindow', params: { count: closing.length, plus: plusOf(closing), hours: rules.replyWindowHours } },
        count: closing.length,
        dueAt: (closing[0] as { closesAt: string }).closesAt,
        href: INBOX,
      });
    }
    if (read.data.comments.length > 0) {
      items.push({ kind: 'message', app: 'social', id: 'wake:comments', title: { key: 'wake.postComments', params: { count: read.data.comments.length, plus: plusOf(read.data.comments) } }, count: read.data.comments.length, href: INBOX });
    }
    return zTodayItems.parse(items);
  },
});

export const engageWakeCommands = [conversationWakeRulesSet, conversationWakeReadFaultsRecord];
// ---------------------------------------------------------------------------------------------------------------------
// The channels rule (#6818, wave 2)
// ---------------------------------------------------------------------------------------------------------------------

// The connections of other modules (bank feeds, ad accounts, e-invoice, marketplaces, accounting, GitHub, the inbox's email connection) are not channels to reconnect: the same list as the Social attention inbox and the
// Today flag (modules/social/src/attention-inbox.ts `socialChannelProvider`, which this package cannot import), built from the same contract constants.
const NON_SOCIAL_PROVIDER_PATTERNS = [...OTHER_MODULE_PROVIDER_PREFIXES.map(likePattern), 'email'];

// kernel.wake.channels: the ids of the Social and messaging channels whose sign-in expired or broke, and the instant the status last changed (the day the wake's window starts), for the wake sweep as a company grant.
// Never a channel's name, an account id or a token. It writes nothing and calls no model; a person's own session, an agent without a company grant and a member-bound grant are refused.
export const wakeChannels = defineQuery({
  name: 'kernel.wake.channels',
  input: zEngageWakeOffsetInput,
  access: ADMINS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<EngageWakeChannels> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp === undefined || ctx.actor.mcp.kind === 'member') throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty mới dùng được truy vấn này');
    // `status_changed_at` records when `status` last changed (#6871), so unrelated writes to a degraded row do not
    // advance its wake day or re-trigger `engage.channel_broken`.
    // Within the lookback like every rule: a channel broken for more than a week is a person's to clear, not news (so connecting a wake-up late does not wake the coworker about old sign-ins).
    const since = new Date(Date.now() - ENGAGE_WAKE_LOOKBACK_DAYS * DAY_MS);
    const rows = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['id', 'status', 'status_changed_at'])
      .where('org_id', '=', ctx.orgId)
      .where('status', 'in', [...ENGAGE_WAKE_CHANNEL_STATUSES])
      .where('status_changed_at', '>=', since)
      .where(sql<boolean>`provider NOT LIKE ALL (${sql.val(NON_SOCIAL_PROVIDER_PATTERNS)}::text[]) AND provider <> ALL (${sql.val([...AD_PROVIDERS])}::text[])`)
      .orderBy('status_changed_at', 'desc')
      .orderBy('id', 'asc')
      .limit(ENGAGE_WAKE_ROWS_MAX)
      .offset(input.offset)
      .execute();
    return zEngageWakeChannels.parse({ channels: rows.map((r) => ({ connectionId: r.id, status: r.status, sinceAt: new Date(r.status_changed_at).toISOString() })) });
  },
});

// kernel.wake.leads (#8175 PR 2): newly arrived open Meta Lead Ads threads (`kind = 'lead'`) in the last 24 hours,
// returning conversation id and opened_at timestamp only (zero customer name, phone, email, or form answers).
// Company grants alone: a person's own session, an agent without a company grant, and a member-bound grant are refused.
export const wakeLeads = defineQuery({
  name: 'kernel.wake.leads',
  input: zEngageWakeOffsetInput,
  access: ADMINS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<EngageWakeLeads> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp === undefined || ctx.actor.mcp.kind === 'member') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty mới dùng được truy vấn này');
    }
    const freshFrom = new Date(Date.now() - ENGAGE_WAKE_FRESH_HOURS * HOUR_MS);
    const rows = await ctx.trx
      .selectFrom('ludy_kernel.conversation')
      .select(['id', 'opened_at'])
      .where('org_id', '=', ctx.orgId)
      .where('kind', '=', 'lead')
      .where('status', 'in', ['new', 'pending'])
      .where('opened_at', '>=', freshFrom)
      .orderBy('opened_at', 'desc')
      .orderBy('id', 'asc')
      .limit(ENGAGE_WAKE_ROWS_MAX)
      .offset(input.offset)
      .execute();
    return zEngageWakeLeads.parse({
      leads: rows.map((r) => ({ id: r.id, since: new Date(r.opened_at).toISOString() })),
    });
  },
});

// kernel.wake.contact_shares (#8183): Zalo OA share-info submissions in the last 7 days, returning ids and timestamp
// only (shareId, conversationId, partyId, sharedAt; zero phone, name, address, or purpose text). Company grants alone.
export const wakeContactShares = defineQuery({
  name: 'kernel.wake.contact_shares',
  input: zEngageWakeOffsetInput,
  access: ADMINS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<EngageWakeContactShares> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp === undefined || ctx.actor.mcp.kind === 'member') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty mới dùng được truy vấn này');
    }
    const since = new Date(Date.now() - ENGAGE_WAKE_LOOKBACK_DAYS * DAY_MS);
    const rows = await ctx.trx
      .selectFrom('ludy_kernel.contact_share_consent')
      .select(['id', 'conversation_id', 'party_id', 'shared_at'])
      .where('org_id', '=', ctx.orgId)
      .where('party_id', 'is not', null)
      .where('shared_at', '>=', since)
      .orderBy('shared_at', 'desc')
      .orderBy('id', 'desc')
      .limit(ENGAGE_WAKE_ROWS_MAX)
      .offset(input.offset)
      .execute();
    return zEngageWakeContactShares.parse({
      shares: rows
        .filter((r): r is typeof r & { party_id: string } => r.party_id !== null)
        .map((r) => ({
          shareId: r.id,
          conversationId: r.conversation_id,
          partyId: r.party_id,
          sharedAt: new Date(r.shared_at).toISOString(),
        })),
    });
  },
});

// kernel.wake.comment_leads (#12845, Wave I1): pending auto-hidden phone comment leads in the last 7 days,
// returning ids and timestamp only (logId, conversationId, detectedAt; zero phone numbers, names, or comment text).
// Whole-org company grants alone.
export const wakeCommentLeads = defineQuery({
  name: 'kernel.wake.comment_leads',
  input: zEngageWakeOffsetInput,
  access: ADMINS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<EngageWakeCommentLeads> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp === undefined || ctx.actor.mcp.kind === 'member') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty mới dùng được truy vấn này');
    }
    const { rows: scope } = await sql<{ whole: boolean }>`
      SELECT coalesce('*' = ANY (ludy_kernel.ctx_le_scope()::text[]), false) AS whole`.execute(ctx.trx);
    if (scope[0]?.whole !== true) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP toàn công ty mới dùng được truy vấn này');
    }
    const since = new Date(Date.now() - ENGAGE_WAKE_LOOKBACK_DAYS * DAY_MS);
    const rows = await ctx.trx
      .selectFrom('ludy_kernel.conversation_comment_log')
      .select(['id', 'conversation_id', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('action_kind', '=', 'auto_hide')
      .where('lead_follow_up_status', '=', 'pending')
      .where('status', 'in', ['queued', 'done'])
      .where('created_at', '>=', since)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(ENGAGE_WAKE_ROWS_MAX)
      .offset(input.offset)
      .execute();
    return zEngageWakeCommentLeads.parse({
      leads: rows.map((r) => ({
        logId: r.id,
        conversationId: r.conversation_id,
        detectedAt: new Date(r.created_at).toISOString(),
      })),
    });
  },
});

export const engageWakeQueries = [conversationWakeRules, wakeConversations, wakeToday, wakeChannels, wakeLeads, wakeContactShares, wakeCommentLeads];
