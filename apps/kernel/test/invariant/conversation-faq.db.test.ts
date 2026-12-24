// SPDX-License-Identifier: AGPL-3.0-only
// Security, tenancy, anti-loop, and lifecycle invariants for Inbox fixed FAQ auto-replies & Uy/Dy mining (#12306, Wave E4):
// - Cross-org RLS isolation on conversation_faq_rule, conversation_faq_hit, conversation_faq_suggestion.
// - Owner/admin-only writes on FAQ settings, rules, and suggestions (members and viewers refused at command & SQL RLS layers).
// - DB CHECK refuses enabled=true without approved_at/approved_by on conversation_faq_rule, and refuses tainted=false on conversation_faq_suggestion.
// - Anti-loop & channel guards: 24h per-rule cap, global cooldown, human-reply suppression, WhatsApp/bot/outbound/history-sync exclusion.
// - Worker-only definer ludy_kernel.conversation_faq_mine_orgs refuses ludy_tenant and requires orgless worker context.
// - Audit rows for kernel.conversation.faq_* contain zero customer PII or raw reply/message body text.
// - ludy_kernel.org_purge deletes conversation_faq_hit, conversation_faq_suggestion, and conversation_faq_rule cleanly.
// Part of the invariant suite: CI runs this file from the base branch on protected-path PRs (AGENTS.md).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { ConversationFaqRuleView, ConversationIngested } from '@ludy/kernel-contract';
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

suite('conversation fixed FAQ auto-reply security invariants on PostgreSQL (#12306)', () => {
  const dbName = `ludy_test_conv_faq_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    const mkUser = async (roleTag: string) =>
      (await upsertIdentity(db, {
        issuer: 'test',
        subject: randomUUID(),
        email: `${tag}-${roleTag}-${randomUUID().slice(0, 8)}@faq-inv.test`,
        name: `${tag} ${roleTag}`,
      })) as string;
    const [owner, admin, member, viewer] = await Promise.all([
      mkUser('owner'),
      mkUser('admin'),
      mkUser('member'),
      mkUser('viewer'),
    ]);
    const { orgId } = await createOrg(rt, asUser(owner), `FAQ Inv Org ${tag}`);
    const fbConn = randomUUID();
    const waConn = randomUUID();
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
        [orgId, admin, member, viewer],
      );
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
         VALUES ($1, $2, 'facebook_page', $3, 'FB Page', $4),
                ($1, $5, 'whatsapp', $6, 'WA', $4)`,
        [orgId, fbConn, `fb-${randomUUID().slice(0, 8)}`, owner, waConn, `wa-${randomUUID().slice(0, 8)}`],
      );
    });
    return { orgId, owner, admin, member, viewer, fbConn, waConn };
  }

  it('enforces cross-org RLS isolation, owner/admin RBAC, DB CHECK constraints, and worker-only definer guards', async () => {
    const org1 = await seedOrg('rls1');
    const org2 = await seedOrg('rls2');

    // Member & viewer cannot mutate FAQ settings, create rules, read admin suggestions, or run mining.
    for (const restricted of [org1.member, org1.viewer]) {
      await expect(
        rt.execute(
          'kernel.conversation.faq_settings_set',
          { enabled: true, cooldownMinutes: 15, humanSilenceMinutes: 60 },
          { actor: asUser(restricted), orgId: org1.orgId },
        ),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        rt.execute(
          'kernel.conversation.faq_rule_create',
          { name: 'Member rule', keywords: ['giá'], replyText: 'Test', approveNow: true, enabled: true },
          { actor: asUser(restricted), orgId: org1.orgId },
        ),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        rt.query('kernel.conversation.faq_suggestions', {}, { actor: asUser(restricted), orgId: org1.orgId }),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        rt.query('kernel.conversation.faq_mine_candidates', { days: 14 }, { actor: asUser(restricted), orgId: org1.orgId }),
      ).rejects.toMatchObject({ status: 403 });
    }

    const rule = await rt.execute<ConversationFaqRuleView>(
      'kernel.conversation.faq_rule_create',
      {
        name: 'Giờ làm việc',
        keywords: ['giờ mở cửa'],
        replyText: 'SECRET_REPLY_BODY_DO_NOT_AUDIT',
        approveNow: true,
        enabled: true,
      },
      { actor: asUser(org1.owner), orgId: org1.orgId },
    );

    // Cross-org SQL reads see zero rows.
    const crossOrgRules = await withTenantUser(org2.orgId, org2.owner, async (c) =>
      (await c.query('SELECT id FROM ludy_kernel.conversation_faq_rule WHERE id = $1', [rule.id])).rows,
    );
    expect(crossOrgRules).toHaveLength(0);

    // Direct SQL write by member is refused by RLS.
    await expect(
      withTenantUser(org1.orgId, org1.member, async (c) => {
        await c.query(
          `INSERT INTO ludy_kernel.conversation_faq_rule (org_id, id, name, keywords, reply_text, created_by, updated_by)
           VALUES ($1, $2, 'Direct', ARRAY['giá'], 'Text', $3, $3)`,
          [org1.orgId, randomUUID(), org1.member],
        );
      }),
    ).rejects.toThrow(/row-level security|permission denied/i);

    // DB CHECK refuses enabled=true without approved_at/approved_by.
    await expect(
      withAdmin(async (c) => {
        await c.query(
          `INSERT INTO ludy_kernel.conversation_faq_rule (org_id, id, name, keywords, reply_text, enabled, created_by, updated_by)
           VALUES ($1, $2, 'Unapproved enabled', ARRAY['giá'], 'Text', true, $3, $3)`,
          [org1.orgId, randomUUID(), org1.owner],
        );
      }),
    ).rejects.toThrow(/check constraint/i);

    // DB CHECK refuses tainted=false on conversation_faq_suggestion.
    await expect(
      withAdmin(async (c) => {
        await c.query(
          `INSERT INTO ludy_kernel.conversation_faq_suggestion
             (org_id, id, coworker, cluster_key, title, sample_count, keywords, draft_reply_text, window_start, window_end, week_key, tainted)
           VALUES ($1, $2, 'dy', 'bad-taint', 'Title', 2, ARRAY['giá'], 'Reply', now() - interval '14 days', now(), '2026-W52', false)`,
          [org1.orgId, randomUUID()],
        );
      }),
    ).rejects.toThrow(/conversation_faq_suggestion_tainted_check|check constraint/i);

    // Worker-only definer refuses ludy_tenant (appPool) and enforces NOT_ORGLESS under workerPool inside org context.
    await expect(
      withTenantUser(org1.orgId, org1.owner, async (c) => {
        await c.query('SELECT org_id FROM ludy_kernel.conversation_faq_mine_orgs(NULL, 10)');
      }),
    ).rejects.toThrow(/permission denied/i);

    const wc = await workerPool.connect();
    try {
      await wc.query('BEGIN');
      await wc.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [org1.orgId]);
      await expect(wc.query('SELECT org_id FROM ludy_kernel.conversation_faq_mine_orgs(NULL, 10)')).rejects.toThrow(
        /NOT_ORGLESS/i,
      );
      await wc.query('ROLLBACK');
    } finally {
      wc.release();
    }
  });

  it('enforces anti-loop caps, zero-PII audit rows, and clean org_purge across all FAQ tables', async () => {
    const o = await seedOrg('loop');
    await rt.execute(
      'kernel.conversation.faq_settings_set',
      { enabled: true, cooldownMinutes: 15, humanSilenceMinutes: 60 },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const rule = await rt.execute<ConversationFaqRuleView>(
      'kernel.conversation.faq_rule_create',
      {
        name: 'Giờ mở cửa',
        keywords: ['giờ mở cửa'],
        replyText: 'Cửa hàng mở cửa từ 08:30 đến 17:30.',
        channels: ['facebook_page', 'zalo_oa'],
        approveNow: true,
        enabled: true,
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );

    const nowIso = new Date().toISOString();
    const ingestAndFaq = async (connectionId: string, events: unknown[], observedAt?: string) => {
      const res = await workerRt.execute<ConversationIngested>(
        'kernel.conversation.ingest',
        { connectionId, ...(observedAt ? { observedAt } : {}), events },
        { actor: asSystem, orgId: o.orgId },
      );
      const results = [];
      for (const candidate of res.faqReplyCandidates ?? []) {
        results.push(
          await workerRt.execute<{ queued: boolean; reason?: string }>(
            'kernel.conversation.faq_reply_enqueue',
            candidate,
            { actor: asSystem, orgId: o.orgId },
          ),
        );
      }
      return results;
    };

    // 1. First inbound message -> queues exactly 1 FAQ auto-reply.
    const r1 = await ingestAndFaq(o.fbConn, [
      { kind: 'direct', threadId: 't1', messageId: 'm1', direction: 'in', contact: { id: 'c1' }, text: 'Giờ mở cửa khi nào? SĐT 0901234567', at: nowIso },
    ]);
    expect(r1).toEqual([{ queued: true, messageId: expect.any(String), ruleId: rule.id }]);

    // 2. Second inbound in same conversation -> blocked by global cooldown / 24h per-rule cap.
    const r2 = await ingestAndFaq(o.fbConn, [
      { kind: 'direct', threadId: 't1', messageId: 'm2', direction: 'in', contact: { id: 'c1' }, text: 'Giờ mở cửa?', at: nowIso },
    ]);
    expect(r2[0]?.queued).toBe(false);

    // 3. WhatsApp, bot, outbound, and history backfill -> ZERO FAQ replies.
    await ingestAndFaq(o.waConn, [
      { kind: 'direct', threadId: 'wa1', messageId: 'wm1', direction: 'in', contact: { id: '84901234567' }, text: 'Giờ mở cửa?', at: nowIso },
    ]);
    await ingestAndFaq(o.fbConn, [
      { kind: 'direct', threadId: 'bot1', messageId: 'bm1', direction: 'in', fromBot: true, contact: { id: 'bot1' }, text: 'Giờ mở cửa?', at: nowIso },
      { kind: 'direct', threadId: 'out1', messageId: 'om1', direction: 'out', contact: { id: 'out1' }, text: 'Giờ mở cửa?', at: nowIso },
    ]);
    await ingestAndFaq(
      o.fbConn,
      [{ kind: 'direct', threadId: 'bf1', messageId: 'bfm1', direction: 'in', contact: { id: 'bf1' }, text: 'Giờ mở cửa?', at: nowIso }],
      nowIso,
    );

    const autoCount = await withAdmin(async (c) => {
      const r = await c.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM ludy_kernel.conversation_message WHERE org_id = $1 AND is_auto_reply = true',
        [o.orgId],
      );
      return Number(r.rows[0]?.n ?? 0);
    });
    expect(autoCount).toBe(1);

    // Audit rows for kernel.conversation.faq_* contain zero customer phone or reply body text.
    const audits = await withAdmin(async (c) => {
      const r = await c.query<{ command: string; detail: Record<string, unknown> }>(
        `SELECT command, detail FROM ludy_kernel.audit_event
         WHERE org_id = $1 AND command LIKE 'kernel.conversation.faq_%'`,
        [o.orgId],
      );
      return r.rows;
    });
    expect(audits.length).toBeGreaterThanOrEqual(2);
    for (const row of audits) {
      const serialized = JSON.stringify(row.detail);
      expect(serialized).not.toContain('0901234567');
      expect(serialized).not.toContain('Cửa hàng mở cửa từ 08:30');
    }

    // Seed a suggestion row and verify org_purge deletes all 3 FAQ tables cleanly.
    const dayMs = 86_400_000;
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.conversation_faq_suggestion
           (org_id, id, coworker, cluster_key, title, sample_count, keywords, draft_reply_text, window_start, window_end, week_key)
         VALUES ($1, $2, 'dy', 'purge-test', 'Purge FAQ', 2, ARRAY['phi ship'], 'Tra loi mau', now() - interval '14 days', now(), '2026-W52')`,
        [o.orgId, randomUUID()],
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
      expect(r.rows[0]?.counts.deleted['ludy_kernel.conversation_faq_hit']).toBe(1);
      expect(r.rows[0]?.counts.deleted['ludy_kernel.conversation_faq_suggestion']).toBe(1);
      expect(r.rows[0]?.counts.deleted['ludy_kernel.conversation_faq_rule']).toBe(1);
      await wc.query('ROLLBACK');
    } finally {
      wc.release();
    }
  });
});
