// SPDX-License-Identifier: AGPL-3.0-only
// Security and behavior invariants for Inbox smart routing, team auto-assignment rules, and workload digest (#12124, Wave D4):
// - Cross-org RLS isolation on ludy_kernel.conversation_routing_rule and ludy_kernel.conversation_routing_cursor.
// - Owner/admin-only writes on both tables and commands (members, viewers, and agents are refused; agents read zero rows).
// - Zero-setup 1-person OPC default (routingEnabled = false leaves inbound threads unassigned).
// - Deterministic first-match routing by priority (provider, channel, kind, Vietnamese diacritic-insensitive keywords),
//   respecting member_availability (away skipped), desk.agent direct permissions, and non-viewer restriction.
// - Human assignment (conversation.assign) and Threads fold preserve assignee and assignment_manual so auto-routing never overrides
//   unless forced by admin.
// - Round-robin cursor advances deterministically with org advisory transaction locking and falls back cleanly to unassigned.
// - Max-50 rule cap, pausing rules referencing removed members, deterministic 7-day workload digest (works with AI off),
//   global + org AI kill switch gate, zero-PII audit rows, and org_purge cleanup.
// Part of the invariant suite: CI runs this file from the base branch on protected-path PRs (AGENTS.md).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  CONVERSATION_ROUTING_RULES_MAX,
  type ConversationAutoAssigned,
  type ConversationRoutingRuleList,
  type ConversationRoutingRuleView,
  type ConversationRoutingSettings,
  type ConversationWorkloadDigest,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { contextToken } from './fixtures/context-token.ts';
import {
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('conversation smart routing invariants on PostgreSQL (#12124)', () => {
  const dbName = `ludy_test_conv_routing_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
  });
  const asSystem = { type: 'system' as const, component: 'conversations' };

  const urlFor = (user: string, password: string) => {
    const u = new URL(adminUrl);
    u.username = dbIds ? dbIds.roleName(user) : user;
    u.password = password;
    return u.toString();
  };

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function withTenantUser<T>(orgId: string, userId: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await appPool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(userId, orgId)]);
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (error) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      c.release();
    }
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    appPool = createDbPool({ connectionString: urlFor('ludy_app', 'test-app-pw'), max: 6 }, dbIds);
    workerPool = createDbPool({ connectionString: urlFor('ludy_worker', 'test-worker-pw'), max: 4 }, dbIds);
    db = createDb(appPool);
    const workerDb = createDb(workerPool);
    const regs = {
      commands: [...kernelCommands],
      queries: [...kernelQueries({ inboundDomain: null })],
    };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(regs);
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(regs);
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  async function seedOrg(tag: string) {
    const mkUser = async (roleTag: string, name: string) =>
      (await upsertIdentity(db, {
        issuer: 'test',
        subject: randomUUID(),
        email: `${tag}-${roleTag}-${randomUUID().slice(0, 8)}@routing-inv.test`,
        name,
      })) as string;

    const [owner, admin, memberA, memberB, viewer] = await Promise.all([
      mkUser('owner', 'Chu Shop'),
      mkUser('admin', 'Quan Ly'),
      mkUser('m1', 'Nhan Vien A'),
      mkUser('m2', 'Nhan Vien B'),
      mkUser('viewer', 'Nguoi Xem'),
    ]);
    const { orgId } = await createOrg(rt, asUser(owner), `Routing Org ${tag}`);
    const zaloConn = randomUUID();
    const fbConn = randomUUID();
    const threadsConn = randomUUID();
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'viewer')`,
        [orgId, admin, memberA, memberB, viewer],
      );
      await c.query(
        `INSERT INTO ludy_kernel.role_permission (role_key, permission)
         VALUES ('desk.agent', 'kernel.conversation.direct.read'),
                ('desk.agent', 'kernel.conversation.direct.write')
         ON CONFLICT DO NOTHING`,
      );
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, granted_by)
         VALUES ($1, $2, 'desk.agent', $4), ($1, $3, 'desk.agent', $4)`,
        [orgId, memberA, memberB, owner],
      );
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
         VALUES ($1, $2, 'zalo_oa', $5, 'Zalo Chinh', $8),
                ($1, $3, 'facebook_page', $6, 'Fanpage Chinh', $8),
                ($1, $4, 'threads', $7, 'Threads Chinh', $8)`,
        [
          orgId,
          zaloConn,
          fbConn,
          threadsConn,
          `zalo-${randomUUID().slice(0, 8)}`,
          `fb-${randomUUID().slice(0, 8)}`,
          `th-${randomUUID().slice(0, 8)}`,
          owner,
        ],
      );
    });
    return { orgId, owner, admin, memberA, memberB, viewer, zaloConn, fbConn, threadsConn };
  }

  it('enforces cross-org RLS isolation and owner/admin-only writes on rules, cursors, settings, and digest', async () => {
    const org1 = await seedOrg('rls1');
    const org2 = await seedOrg('rls2');

    // Default OPC state is routingEnabled = false, fallbackMode = 'unassigned', overdueReplyMinutes = null.
    const initial = await rt.query<ConversationRoutingSettings>(
      'kernel.conversation.routing_settings',
      {},
      { actor: asUser(org1.owner), orgId: org1.orgId },
    );
    expect(initial).toEqual({
      routingEnabled: false,
      fallbackMode: 'unassigned',
      overdueReplyMinutes: null,
    });

    // Member and viewer can read routing_settings (for Inbox overdue badge) but cannot mutate settings, read/write admin rules RPC, or view team workload digest.
    const memberSettings = await rt.query<ConversationRoutingSettings>(
      'kernel.conversation.routing_settings',
      {},
      { actor: asUser(org1.memberA), orgId: org1.orgId },
    );
    expect(memberSettings.routingEnabled).toBe(false);

    for (const restricted of [org1.memberA, org1.viewer]) {
      await expect(
        rt.execute(
          'kernel.conversation.routing_settings_set',
          { routingEnabled: true, fallbackMode: 'round_robin', overdueReplyMinutes: 30 },
          { actor: asUser(restricted), orgId: org1.orgId },
        ),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        rt.query('kernel.conversation.routing_rules', {}, { actor: asUser(restricted), orgId: org1.orgId }),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        rt.execute(
          'kernel.conversation.routing_rule_create',
          { name: 'Member rule', priority: 10, assignMode: 'round_robin', poolUserIds: [] },
          { actor: asUser(restricted), orgId: org1.orgId },
        ),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        rt.query('kernel.conversation.workload_digest', { days: 7 }, { actor: asUser(restricted), orgId: org1.orgId }),
      ).rejects.toMatchObject({ status: 403 });
    }

    // Owner/admin can create and list rules in own org; another org sees zero rules.
    const created = await rt.execute<ConversationRoutingRuleView>(
      'kernel.conversation.routing_rule_create',
      {
        name: 'Bao gia Zalo',
        priority: 10,
        channelProvider: 'zalo_oa',
        keywordTags: ['báo giá'],
        assignMode: 'member',
        assigneeUserId: org1.memberA,
      },
      { actor: asUser(org1.admin), orgId: org1.orgId },
    );
    expect(created.id).toBeTruthy();

    const adminRead = await rt.query<ConversationRoutingRuleList>(
      'kernel.conversation.routing_rules',
      {},
      { actor: asUser(org1.owner), orgId: org1.orgId },
    );
    expect(adminRead.rules.map((r) => r.id)).toEqual([created.id]);

    const otherOrgRead = await rt.query<ConversationRoutingRuleList>(
      'kernel.conversation.routing_rules',
      {},
      { actor: asUser(org2.owner), orgId: org2.orgId },
    );
    expect(otherOrgRead.rules).toEqual([]);

    // Direct SQL under ludy_tenant enforces cross-org isolation and member write denial.
    const crossOrgRows = await withTenantUser(org2.orgId, org2.owner, async (c) => {
      const res = await c.query('SELECT id FROM ludy_kernel.conversation_routing_rule WHERE id = $1', [created.id]);
      return res.rows;
    });
    expect(crossOrgRows).toHaveLength(0);

    await expect(
      withTenantUser(org1.orgId, org1.memberA, async (c) => {
        await c.query(
          `INSERT INTO ludy_kernel.conversation_routing_rule
             (org_id, id, name, priority, assign_mode, created_by, updated_by)
           VALUES ($1, $2, 'Direct insert', 50, 'round_robin', $3, $3)`,
          [org1.orgId, randomUUID(), org1.memberA],
        );
      }),
    ).rejects.toThrow(/row-level security|permission denied/i);

    await expect(
      withTenantUser(org1.orgId, org1.memberA, async (c) => {
        await c.query(
          `INSERT INTO ludy_kernel.conversation_routing_cursor (org_id, id, key, last_user_id)
           VALUES ($1, $2, 'member-cursor', $3)`,
          [org1.orgId, randomUUID(), org1.memberA],
        );
      }),
    ).rejects.toThrow(/row-level security|permission denied/i);

    // Reject assigning a viewer in an enabled rule.
    await expect(
      rt.execute(
        'kernel.conversation.routing_rule_create',
        { name: 'Viewer rule', priority: 20, assignMode: 'member', assigneeUserId: org1.viewer },
        { actor: asUser(org1.owner), orgId: org1.orgId },
      ),
    ).rejects.toMatchObject({ status: 422 });
  });

  it('keeps OPC inbound threads unassigned when OFF, routes deterministically when ON, respects availability/permissions/manual lock/Threads fold, and advances round-robin', async () => {
    const o = await seedOrg('flow');

    // 1. Default OFF: inbound message stays unassigned.
    await workerRt.execute(
      'kernel.conversation.ingest',
      {
        connectionId: o.zaloConn,
        events: [
          {
            kind: 'direct',
            threadId: 'zalo-off-1',
            messageId: 'm-off-1',
            direction: 'in',
            contact: { id: 'cust-1', name: 'Khach 1' },
            text: 'Cho minh xin bao gia goi doanh nghiep',
            at: new Date().toISOString(),
          },
        ],
      },
      { actor: asSystem, orgId: o.orgId },
    );

    const offRow = await withAdmin(async (c) => {
      const r = await c.query<{ assignee_user_id: string | null; assignment_manual: boolean }>(
        `SELECT assignee_user_id::text, assignment_manual FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = 'zalo-off-1'`,
        [o.orgId],
      );
      return r.rows[0];
    });
    expect(offRow).toEqual({ assignee_user_id: null, assignment_manual: false });

    // 2. Enable routing + overdue threshold + two ordered rules:
    //    Rule 1 (priority 10): Vietnamese keyword "báo giá" -> specific memberA
    //    Rule 2 (priority 20): Facebook Page comment_thread -> round_robin pool [memberA, memberB]
    await rt.execute(
      'kernel.conversation.routing_settings_set',
      { routingEnabled: true, fallbackMode: 'unassigned', overdueReplyMinutes: 15 },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const quoteRule = await rt.execute<ConversationRoutingRuleView>(
      'kernel.conversation.routing_rule_create',
      {
        name: 'Bao gia nhanh',
        priority: 10,
        channelProvider: 'zalo_oa',
        keywordTags: ['báo giá'],
        assignMode: 'member',
        assigneeUserId: o.memberA,
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const rrPool = [o.memberA, o.memberB].sort();
    const fbRule = await rt.execute<ConversationRoutingRuleView>(
      'kernel.conversation.routing_rule_create',
      {
        name: 'Binh luan Facebook chia deu',
        priority: 20,
        channelProvider: 'facebook_page',
        conversationKind: 'comment_thread',
        assignMode: 'round_robin',
        poolUserIds: rrPool,
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(quoteRule.priority).toBe(10);
    expect(fbRule.priority).toBe(20);

    // Diacritic-insensitive keyword match ("bao gia" matches "báo giá") assigns memberA.
    await workerRt.execute(
      'kernel.conversation.ingest',
      {
        connectionId: o.zaloConn,
        events: [
          {
            kind: 'direct',
            threadId: 'zalo-quote-1',
            messageId: 'm-quote-1',
            direction: 'in',
            contact: { id: 'cust-2', name: 'Khach 2' },
            text: 'Shop oi gui bao gia giup minh',
            at: new Date().toISOString(),
          },
        ],
      },
      { actor: asSystem, orgId: o.orgId },
    );
    const quoteConv = await withAdmin(async (c) => {
      const r = await c.query<{ id: string; assignee_user_id: string | null; assignment_manual: boolean }>(
        `SELECT id::text, assignee_user_id::text, assignment_manual FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = 'zalo-quote-1'`,
        [o.orgId],
      );
      return r.rows[0]!;
    });
    expect(quoteConv.assignee_user_id).toBe(o.memberA);
    expect(quoteConv.assignment_manual).toBe(false);

    // 3. Human manual assignment sets assignment_manual = true; non-forced auto_assign will not override.
    await rt.execute(
      'kernel.conversation.assign',
      { conversationId: quoteConv.id, assigneeUserId: o.memberB },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const afterManual = await withAdmin(async (c) => {
      const r = await c.query<{ assignee_user_id: string | null; assignment_manual: boolean }>(
        `SELECT assignee_user_id::text, assignment_manual FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2`,
        [o.orgId, quoteConv.id],
      );
      return r.rows[0]!;
    });
    expect(afterManual).toEqual({ assignee_user_id: o.memberB, assignment_manual: true });

    const skippedManual = await rt.execute<ConversationAutoAssigned>(
      'kernel.conversation.auto_assign',
      { conversationId: quoteConv.id, force: false },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(skippedManual.skippedReason).toBe('already_assigned');
    expect(skippedManual.assigneeUserId).toBe(o.memberB);

    // Forced admin auto_assign re-evaluates and reassigns back to memberA (matching quoteRule).
    const forced = await rt.execute<ConversationAutoAssigned>(
      'kernel.conversation.auto_assign',
      { conversationId: quoteConv.id, force: true },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(forced.assigned).toBe(true);
    expect(forced.assigneeUserId).toBe(o.memberA);
    expect(forced.matchedRuleId).toBe(quoteRule.id);

    // 3b. Setting an intent as an ordinary desk.agent member keeps CV3's "nothing is routed/assigned" invariant
    //     and never fails with RLS 42501 on conversation_routing_cursor even when routing is enabled.
    await rt.execute(
      'kernel.conversation.set_intent',
      { conversationId: quoteConv.id, intent: 'order_or_price' },
      { actor: asUser(o.memberA), orgId: o.orgId },
    );
    const afterIntent = await withAdmin(async (c) => {
      const r = await c.query<{ assignee_user_id: string | null; intent: string | null }>(
        `SELECT assignee_user_id::text, intent FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2`,
        [o.orgId, quoteConv.id],
      );
      return r.rows[0]!;
    });
    expect(afterIntent).toEqual({ assignee_user_id: o.memberA, intent: 'order_or_price' });

    // 4. Threads fold regression: a reply thread manually assigned to memberB must keep memberB & assignment_manual
    //    when its parent message arrives later and triggers foldThreadsOpenedByMessage (never overwritten by auto-routing).
    await rt.execute(
      'kernel.conversation.routing_rule_create',
      {
        name: 'Threads rule to memberA',
        priority: 25,
        channelProvider: 'threads',
        conversationKind: 'comment_thread',
        assignMode: 'member',
        assigneeUserId: o.memberA,
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    await workerRt.execute(
      'kernel.conversation.ingest',
      {
        connectionId: o.threadsConn,
        events: [
          {
            kind: 'comment_thread',
            threadId: 'th-parent-msg',
            postId: 'th-root-post',
            messageId: 'th-reply-msg',
            direction: 'in',
            contact: { id: 'th-cust-1', name: 'Threads 1' },
            text: 'Reply arrived first',
            at: new Date().toISOString(),
          },
        ],
      },
      { actor: asSystem, orgId: o.orgId },
    );
    const childThread = await withAdmin(async (c) => {
      const r = await c.query<{ id: string }>(
        `SELECT id::text FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = 'th-parent-msg'`,
        [o.orgId],
      );
      return r.rows[0]!;
    });
    await rt.execute(
      'kernel.conversation.assign',
      { conversationId: childThread.id, assigneeUserId: o.memberB },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    await workerRt.execute(
      'kernel.conversation.ingest',
      {
        connectionId: o.threadsConn,
        events: [
          {
            kind: 'comment_thread',
            threadId: 'th-root-post',
            postId: 'th-root-post',
            messageId: 'th-parent-msg',
            direction: 'in',
            contact: { id: 'th-cust-2', name: 'Threads 2' },
            text: 'Parent arrived second',
            at: new Date().toISOString(),
          },
        ],
      },
      { actor: asSystem, orgId: o.orgId },
    );
    const foldedRow = await withAdmin(async (c) => {
      const r = await c.query<{ assignee_user_id: string | null; assignment_manual: boolean }>(
        `SELECT assignee_user_id::text, assignment_manual FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = 'th-root-post'`,
        [o.orgId],
      );
      return r.rows[0]!;
    });
    expect(foldedRow).toEqual({ assignee_user_id: o.memberB, assignment_manual: true });

    // 5. Round-robin pool alternates deterministically: rrPool[0], then rrPool[1], then wraps to rrPool[0].
    const fbAssignees: Array<string | null> = [];
    for (let i = 1; i <= 3; i += 1) {
      await workerRt.execute(
        'kernel.conversation.ingest',
        {
          connectionId: o.fbConn,
          events: [
            {
              kind: 'comment_thread',
              threadId: `fb-rr-${i}`,
              postId: 'post-1',
              messageId: `m-fb-${i}`,
              direction: 'in',
              contact: { id: `fb-cust-${i}`, name: `FB ${i}` },
              text: 'San pham nay con hang khong shop?',
              at: new Date().toISOString(),
            },
          ],
        },
        { actor: asSystem, orgId: o.orgId },
      );
      const row = await withAdmin(async (c) => {
        const r = await c.query<{ assignee_user_id: string | null }>(
          `SELECT assignee_user_id::text FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = $2`,
          [o.orgId, `fb-rr-${i}`],
        );
        return r.rows[0]!;
      });
      fbAssignees.push(row.assignee_user_id);
    }
    expect(fbAssignees).toEqual([rrPool[0], rrPool[1], rrPool[0]]);

    // 6. Away member is skipped by availability check; if all candidates are away, thread stays unassigned cleanly.
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.member_availability (org_id, user_id, status, until)
         VALUES ($1, $2, 'away', now() + interval '4 hours')
         ON CONFLICT (org_id, user_id) DO UPDATE SET status = 'away', until = now() + interval '4 hours'`,
        [o.orgId, o.memberA],
      );
    });
    await workerRt.execute(
      'kernel.conversation.ingest',
      {
        connectionId: o.zaloConn,
        events: [
          {
            kind: 'direct',
            threadId: 'zalo-away-1',
            messageId: 'm-away-1',
            direction: 'in',
            contact: { id: 'cust-away', name: 'Khach Away' },
            text: 'Can bao gia gap',
            at: new Date().toISOString(),
          },
        ],
      },
      { actor: asSystem, orgId: o.orgId },
    );
    const awayConv = await withAdmin(async (c) => {
      const r = await c.query<{ assignee_user_id: string | null }>(
        `SELECT assignee_user_id::text FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = 'zalo-away-1'`,
        [o.orgId],
      );
      return r.rows[0]!;
    });
    expect(awayConv.assignee_user_id).toBeNull();

    // 7. Member without desk.agent direct permissions cannot receive direct threads even in fallback round_robin.
    await withAdmin(async (c) => {
      await c.query(`DELETE FROM ludy_kernel.role_assignment WHERE org_id = $1 AND user_id = $2 AND role_key = 'desk.agent'`, [
        o.orgId,
        o.memberB,
      ]);
      await c.query(
        `INSERT INTO ludy_kernel.member_availability (org_id, user_id, status, until)
         VALUES ($1, $2, 'away', now() + interval '4 hours'),
                ($1, $3, 'away', now() + interval '4 hours')
         ON CONFLICT (org_id, user_id) DO UPDATE SET status = 'away', until = now() + interval '4 hours'`,
        [o.orgId, o.owner, o.admin],
      );
    });
    await rt.execute(
      'kernel.conversation.routing_settings_set',
      { routingEnabled: true, fallbackMode: 'round_robin', overdueReplyMinutes: 15 },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    await workerRt.execute(
      'kernel.conversation.ingest',
      {
        connectionId: o.zaloConn,
        events: [
          {
            kind: 'direct',
            threadId: 'zalo-noperm-1',
            messageId: 'm-noperm-1',
            direction: 'in',
            contact: { id: 'cust-noperm', name: 'Khach NoPerm' },
            text: 'Tin nhan thuong khong trung tu khoa',
            at: new Date().toISOString(),
          },
        ],
      },
      { actor: asSystem, orgId: o.orgId },
    );
    const noPermConv = await withAdmin(async (c) => {
      const r = await c.query<{ assignee_user_id: string | null }>(
        `SELECT assignee_user_id::text FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = 'zalo-noperm-1'`,
        [o.orgId],
      );
      return r.rows[0]!;
    });
    expect(noPermConv.assignee_user_id).toBeNull();

    // 8. Deterministic 7-day workload digest runs with zero AI and computes SQL-aggregated totals.
    const digest = await rt.query<ConversationWorkloadDigest>(
      'kernel.conversation.workload_digest',
      { days: 7 },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(digest.windowDays).toBe(7);
    expect(digest.generatedAt).toBeTruthy();
    expect(digest.routingEnabled).toBe(true);
    expect(digest.activeRuleCount).toBe(3);
    expect(digest.totalOpen).toBeGreaterThanOrEqual(7);
    expect(digest.totalUnassigned).toBeGreaterThanOrEqual(3);
    expect(digest.members.every((m) => m.userId !== o.viewer)).toBe(true);

    // 9. Audit rows for routing commands contain zero customer PII or raw keyword text.
    const audits = await withAdmin(async (c) => {
      const r = await c.query<{ command: string; detail: Record<string, unknown> }>(
        `SELECT command, detail FROM ludy_kernel.audit_event
         WHERE org_id = $1 AND command LIKE 'kernel.conversation.routing_%'`,
        [o.orgId],
      );
      return r.rows;
    });
    expect(audits.length).toBeGreaterThanOrEqual(3);
    for (const row of audits) {
      const serialized = JSON.stringify(row.detail);
      expect(serialized).not.toContain('báo giá');
      expect(serialized).not.toContain('Khach');
    }
  });

  it('enforces the 50-rule org cap, allows pausing rules with demoted members, and cleans up on org_purge', async () => {
    const o = await seedOrg('cap');

    // Seed 49 rules directly and create the 50th via command, then verify the 51st is refused with ROUTING_RULES_LIMIT.
    await withAdmin(async (c) => {
      for (let i = 1; i < CONVERSATION_ROUTING_RULES_MAX; i += 1) {
        await c.query(
          `INSERT INTO ludy_kernel.conversation_routing_rule
             (org_id, id, name, priority, assign_mode, created_by, updated_by)
           VALUES ($1, $2, $3, $4, 'round_robin', $5, $5)`,
          [o.orgId, randomUUID(), `Seed ${i}`, i * 10, o.owner],
        );
      }
    });

    const fiftieth = await rt.execute<ConversationRoutingRuleView>(
      'kernel.conversation.routing_rule_create',
      { name: 'Rule 50', priority: 900, assignMode: 'member', assigneeUserId: o.memberA },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(fiftieth.name).toBe('Rule 50');

    await expect(
      rt.execute(
        'kernel.conversation.routing_rule_create',
        { name: 'Rule 51', priority: 910, assignMode: 'round_robin', poolUserIds: [] },
        { actor: asUser(o.owner), orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ status: 422, code: 'ROUTING_RULES_LIMIT' });

    // Demote memberA to viewer and verify admin can still pause (disable) Rule 50 without ROUTING_MEMBER_NOT_ELIGIBLE.
    await withAdmin(async (c) => {
      await c.query(`UPDATE ludy_kernel.tenant_member SET role = 'viewer' WHERE org_id = $1 AND user_id = $2`, [
        o.orgId,
        o.memberA,
      ]);
    });
    const paused = await rt.execute<ConversationRoutingRuleView>(
      'kernel.conversation.routing_rule_update',
      {
        id: fiftieth.id,
        name: fiftieth.name,
        priority: fiftieth.priority,
        enabled: false,
        channelProvider: fiftieth.channelProvider,
        channelConnectionId: fiftieth.channelConnectionId,
        conversationKind: fiftieth.conversationKind,
        keywordTags: fiftieth.keywordTags,
        assignMode: fiftieth.assignMode,
        assigneeUserId: fiftieth.assigneeUserId,
        poolUserIds: fiftieth.poolUserIds,
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(paused.enabled).toBe(false);

    // Reorder and delete work cleanly.
    const listed = await rt.query<ConversationRoutingRuleList>(
      'kernel.conversation.routing_rules',
      {},
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const reversed = [...listed.rules].reverse().map((r) => r.id);
    await rt.execute(
      'kernel.conversation.routing_rule_reorder',
      { ruleIds: reversed },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const afterReorder = await rt.query<ConversationRoutingRuleList>(
      'kernel.conversation.routing_rules',
      {},
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(afterReorder.rules[0]?.id).toBe(fiftieth.id);

    await rt.execute(
      'kernel.conversation.routing_rule_delete',
      { id: fiftieth.id },
      { actor: asUser(o.owner), orgId: o.orgId },
    );

    // Removing a member who manually owned a thread clears assignment_manual atomically with ON DELETE SET NULL,
    // so subsequent customer messages auto-route cleanly instead of staying stuck as manual_override.
    await rt.execute(
      'kernel.conversation.routing_settings_set',
      { routingEnabled: true, fallbackMode: 'round_robin', overdueReplyMinutes: 30 },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    await rt.execute(
      'kernel.conversation.routing_rule_create',
      {
        name: 'Post-removal rule to owner',
        priority: 1,
        channelProvider: 'zalo_oa',
        conversationKind: 'direct',
        keywordTags: ['tiep tuc'],
        assignMode: 'member',
        assigneeUserId: o.owner,
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    await workerRt.execute(
      'kernel.conversation.ingest',
      {
        connectionId: o.zaloConn,
        events: [
          {
            kind: 'direct',
            threadId: 'zalo-removed-member',
            messageId: 'm-rem-1',
            direction: 'in',
            contact: { id: 'cust-rem', name: 'Khach Removed' },
            text: 'Chao shop',
            at: new Date().toISOString(),
          },
        ],
      },
      { actor: asSystem, orgId: o.orgId },
    );
    const remThread = await withAdmin(async (c) => {
      const r = await c.query<{ id: string }>(
        `SELECT id::text FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = 'zalo-removed-member'`,
        [o.orgId],
      );
      return r.rows[0]!;
    });
    await rt.execute(
      'kernel.conversation.assign',
      { conversationId: remThread.id, assigneeUserId: o.memberB },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    await rt.execute(
      'kernel.member.remove',
      { userId: o.memberB },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const afterRemove = await withAdmin(async (c) => {
      const r = await c.query<{ assignee_user_id: string | null; assignment_manual: boolean }>(
        `SELECT assignee_user_id::text, assignment_manual FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2`,
        [o.orgId, remThread.id],
      );
      return r.rows[0]!;
    });
    expect(afterRemove).toEqual({ assignee_user_id: null, assignment_manual: false });

    await workerRt.execute(
      'kernel.conversation.ingest',
      {
        connectionId: o.zaloConn,
        events: [
          {
            kind: 'direct',
            threadId: 'zalo-removed-member',
            messageId: 'm-rem-2',
            direction: 'in',
            contact: { id: 'cust-rem', name: 'Khach Removed' },
            text: 'Tiep tuc don hang giup minh',
            at: new Date(Date.now() + 5_000).toISOString(),
          },
        ],
      },
      { actor: asSystem, orgId: o.orgId },
    );
    const afterFollowup = await withAdmin(async (c) => {
      const r = await c.query<{ assignee_user_id: string | null; assignment_manual: boolean }>(
        `SELECT assignee_user_id::text, assignment_manual FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2`,
        [o.orgId, remThread.id],
      );
      return r.rows[0]!;
    });
    expect(afterFollowup).toEqual({ assignee_user_id: o.owner, assignment_manual: false });

    // Seed a cursor row and verify org_purge deletes both routing tables cleanly inside worker system context.
    const dayMs = 86_400_000;
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.conversation_routing_cursor (org_id, id, key, last_user_id)
         VALUES ($1, $2, 'fallback:default', $3)`,
        [o.orgId, randomUUID(), o.owner],
      );
      const def = (await c.query<{ def: string }>("SELECT pg_get_functiondef('ludy_kernel.org_purge(integer)'::regprocedure) AS def")).rows[0]?.def ?? '';
      expect(def).toContain('ludy_kernel.conversation_routing_cursor');
      expect(def).toContain('ludy_kernel.conversation_routing_rule');
      expect(def.indexOf('ludy_kernel.conversation_routing_rule')).toBeLessThan(
        def.indexOf('ludy_kernel.channel_connection'),
      );

      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [o.orgId]);
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'::jsonb),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2"}'::jsonb)`,
        [
          o.orgId,
          new Date(Date.now() - 36 * dayMs),
          o.owner,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
      await c.query('COMMIT');
    });

    const wc = await workerPool.connect();
    try {
      await wc.query('BEGIN');
      await wc.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [o.orgId]);
      const r = await wc.query<{ outcome: string; counts: { deleted: Record<string, number> } }>(
        'SELECT outcome, counts FROM ludy_kernel.org_purge(30)',
      );
      expect(r.rows[0]?.outcome).toBe('ok');
      // 2 cursors: one created by the round-robin rule during "Chao shop" ingest, plus fallback:default seeded above.
      expect(r.rows[0]?.counts.deleted['ludy_kernel.conversation_routing_cursor']).toBe(2);
      // 50 rules: 49 seeded + Rule 50 - Rule 50 + Post-removal rule.
      expect(r.rows[0]?.counts.deleted['ludy_kernel.conversation_routing_rule']).toBe(CONVERSATION_ROUTING_RULES_MAX);
      await wc.query('ROLLBACK');
    } finally {
      wc.release();
    }
  });
});
