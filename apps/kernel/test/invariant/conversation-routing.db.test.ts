// SPDX-License-Identifier: AGPL-3.0-only
// Security, tenancy, and lifecycle invariants for Inbox smart routing (#12124, Wave D4):
// - Cross-org RLS isolation on ludy_kernel.conversation_routing_rule and ludy_kernel.conversation_routing_cursor.
// - Owner/admin-only writes on both tables, routing commands, and workload digest (members and viewers are refused).
// - Viewer accounts are refused as assignees in enabled rules.
// - Audit rows for routing commands contain zero customer PII or raw keyword text.
// - Removing a member via kernel.member.remove atomically clears assignment_manual with ON DELETE SET NULL.
// - ludy_kernel.org_purge cleans up both routing tables cleanly before channel_connection.
// Product behavior tests live in apps/kernel/test/conversation-routing.db.test.ts.
// Part of the invariant suite: CI runs this file from the base branch on protected-path PRs (AGENTS.md).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  ConversationRoutingRuleList,
  ConversationRoutingRuleView,
  ConversationRoutingSettings,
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

suite('conversation smart routing security invariants on PostgreSQL (#12124)', () => {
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
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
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
    const { orgId } = await createOrg(rt, asUser(owner), `Routing Inv Org ${tag}`);
    const zaloConn = randomUUID();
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
         VALUES ($1, $2, 'zalo_oa', $3, 'Zalo Chinh', $4)`,
        [orgId, zaloConn, `zalo-${randomUUID().slice(0, 8)}`, owner],
      );
    });
    return { orgId, owner, admin, memberA, memberB, viewer, zaloConn };
  }

  it('enforces cross-org RLS isolation, owner/admin-only writes, viewer refusal, and zero-PII audit rows', async () => {
    const org1 = await seedOrg('rls1');
    const org2 = await seedOrg('rls2');

    // Member can read routing_settings (for Inbox overdue badge) but cannot mutate settings, read/write rules, or view team workload digest.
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
    ).rejects.toMatchObject({ status: 422, code: 'ROUTING_MEMBER_NOT_ELIGIBLE' });

    // Audit rows for routing commands contain zero customer PII or raw keyword text.
    const audits = await withAdmin(async (c) => {
      const r = await c.query<{ command: string; detail: Record<string, unknown> }>(
        `SELECT command, detail FROM ludy_kernel.audit_event
         WHERE org_id = $1 AND command LIKE 'kernel.conversation.routing_%'`,
        [org1.orgId],
      );
      return r.rows;
    });
    expect(audits.length).toBeGreaterThanOrEqual(1);
    for (const row of audits) {
      const serialized = JSON.stringify(row.detail);
      expect(serialized).not.toContain('báo giá');
    }
  });

  it('clears assignment_manual atomically on member removal and cleans both routing tables on org_purge', async () => {
    const o = await seedOrg('lifecycle');

    await rt.execute(
      'kernel.conversation.routing_rule_create',
      {
        name: 'Rule 1',
        priority: 10,
        channelProvider: 'zalo_oa',
        channelConnectionId: o.zaloConn,
        assignMode: 'member',
        assigneeUserId: o.owner,
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    await rt.execute(
      'kernel.conversation.routing_rule_create',
      {
        name: 'Rule 2',
        priority: 20,
        assignMode: 'round_robin',
        poolUserIds: [o.owner, o.memberA],
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );

    // Ingest a thread, manually assign memberB, then remove memberB (MFA step-up) and verify trigger clears assignment_manual.
    await workerRt.execute(
      'kernel.conversation.ingest',
      {
        connectionId: o.zaloConn,
        events: [
          {
            kind: 'direct',
            threadId: 'zalo-inv-rem',
            messageId: 'm-inv-rem-1',
            direction: 'in',
            contact: { id: 'cust-inv-rem', name: 'Khach Inv' },
            text: 'Chao shop',
            at: new Date().toISOString(),
          },
        ],
      },
      { actor: asSystem, orgId: o.orgId },
    );
    const remThread = await withAdmin(async (c) => {
      const r = await c.query<{ id: string }>(
        `SELECT id::text FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = 'zalo-inv-rem'`,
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
      { actor: asMfa(o.owner), orgId: o.orgId },
    );
    const afterRemove = await withAdmin(async (c) => {
      const r = await c.query<{ assignee_user_id: string | null; assignment_manual: boolean }>(
        `SELECT assignee_user_id::text, assignment_manual FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2`,
        [o.orgId, remThread.id],
      );
      return r.rows[0]!;
    });
    expect(afterRemove).toEqual({ assignee_user_id: null, assignment_manual: false });

    // Seed a cursor row and verify org_purge deletes both routing tables cleanly before channel_connection.
    const dayMs = 86_400_000;
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.conversation_routing_cursor (org_id, id, key, last_user_id)
         VALUES ($1, $2, 'fallback:default', $3)`,
        [o.orgId, randomUUID(), o.owner],
      );
      const def =
        (await c.query<{ def: string }>("SELECT pg_get_functiondef('ludy_kernel.org_purge(integer)'::regprocedure) AS def"))
          .rows[0]?.def ?? '';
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
      expect(r.rows[0]?.counts.deleted['ludy_kernel.conversation_routing_cursor']).toBe(1);
      expect(r.rows[0]?.counts.deleted['ludy_kernel.conversation_routing_rule']).toBe(2);
      await wc.query('ROLLBACK');
    } finally {
      wc.release();
    }
  });
});
