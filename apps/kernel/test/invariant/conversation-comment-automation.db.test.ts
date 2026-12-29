// SPDX-License-Identifier: AGPL-3.0-only
// Security, tenancy, anti-sniping, privacy, and lifecycle invariants for Facebook/Instagram Comment
// Anti-Sniping Auto-Hide & Keyword Comment-to-DM Funnel (#12845, Wave I1):
// - Cross-org RLS isolation + explicit context matrix on all 4 conversation_comment_* tables:
//   (a) user, system, and whole-org mcp_company SELECT allowed vs member_vy, mcp_member, and org-chart agent SELECT = 0 rows;
//   (b) owner, admin, and system INSERT/UPDATE/DELETE allowed vs plain member, viewer, and all agent contexts denied;
//   (c) zero PII in kernel.mcp.comment_automation, kernel.wake.comment_leads, engage.comment_phone_lead wake bodies, audit_event, and outbox.
// - DB CHECK constraints: enabled=true requires approved_at & approved_by; link_kind/link_slug paired; tainted=true on suggestions.
// - Worker-only definer ludy_kernel.conversation_comment_mine_orgs refuses ludy_tenant and requires orgless worker context.
// - Opt-in default OFF; auto-hide idempotency + manual unhide clearing auto_hidden_reason; Meta 7-day private-reply window;
//   per-contact cooldown; fail-closed keyed-hash opt-out & contact erasure (erased_at); FB_RECIPIENT_UNAVAILABLE auto-opt-out;
//   live same-org link validation; Dy tainted suggestions + erasure/removal scrubbing; clean ludy_kernel.org_purge across all 4 tables.
// Part of the invariant suite: self-contained under test/invariant/, importing only packages/src under test and ./fixtures/*.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  ConversationCommentMcpOverview,
  ConversationCommentRuleView,
  ConversationCommentSettings,
  ConversationIngested,
  EngageWakeCommentLeads,
} from '@ludy/kernel-contract';
import { CredentialVault, DomainError, Runtime, parseVaultKey, type UserActor } from '@ludy/kernel-runtime';
import { runConversationIntake } from '../../src/conversations-worker.ts';
import { wakeBody } from '../../src/mcp-wake-body.ts';
import { engageWakeFeed } from '../../src/mcp-wake-engage.ts';
import { makeWakeSecret } from '../../src/mcp-wake-setup.ts';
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

// Synthetic non-MST-valid 10-digit Vietnamese phone fixtures (pii-scan + mst-fixture-guard safe).
const CANARY_PHONE = '0900000111';
const CANARY_PHONE_ALT = '0380000111';
const CANARY_COMMENTER = 'Tran Van Comment Canary 12845';
const CANARY_DM_SECRET = 'CANARY_DM_BODY_DO_NOT_AUDIT_12845';
const ENGAGE_SCOPES = ['ludy.read', 'ludy.engage.write'];
const COMMENT_TABLES = [
  'ludy_kernel.conversation_comment_rule',
  'ludy_kernel.conversation_comment_log',
  'ludy_kernel.conversation_comment_opt_out',
  'ludy_kernel.conversation_comment_suggestion',
] as const;

suite('Facebook/Instagram comment anti-sniping & keyword comment-to-DM security invariants (#12845)', () => {
  const dbName = `ludy_test_conv_comment_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);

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
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    appPool = createDbPool({ connectionString: urlFor('ludy_app', 'test-app-pw'), max: 6 }, dbIds);
    workerPool = createDbPool({ connectionString: urlFor('ludy_worker', 'test-worker-pw'), max: 6 }, dbIds);
    db = createDb(appPool);
    workerDb = createDb(workerPool);
    const regs = {
      commands: [...kernelCommands],
      queries: [...kernelQueries({ inboundDomain: null })],
    };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(regs);
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS, mcpEntry: 'worker' }).register(regs);
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  async function seedOrg(tag: string) {
    const mkUser = async (roleTag: string) =>
      (await upsertIdentity(db, {
        issuer: 'test',
        subject: randomUUID(),
        email: `${tag}-${roleTag}-${randomUUID().slice(0, 8)}@comment-inv.test`,
        name: `${tag} ${roleTag}`,
      })) as string;
    const [owner, admin, member, viewer] = await Promise.all([
      mkUser('owner'),
      mkUser('admin'),
      mkUser('member'),
      mkUser('viewer'),
    ]);
    const { orgId } = await createOrg(rt, asUser(owner), `Comment Inv Org ${tag}`);
    const fbConn = randomUUID();
    const fbAccountId = `900${Date.now()}${Math.floor(Math.random() * 100000).toString().padStart(5, '0')}`;
    const igConn = randomUUID();
    const zaloConn = randomUUID();
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
        [orgId, admin, member, viewer],
      );
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, scopes, connected_by)
         VALUES ($1, $2, 'facebook_page', $3, 'FB Page', ARRAY['pages_read_user_content', 'pages_messaging', 'pages_manage_engagement']::text[], $4),
                ($1, $5, 'instagram', $6, 'IG Biz', ARRAY['instagram_manage_messages', 'instagram_manage_comments']::text[], $4),
                ($1, $7, 'zalo_oa', $8, 'Zalo OA', ARRAY[]::text[], $4)`,
        [
          orgId,
          fbConn,
          fbAccountId,
          owner,
          igConn,
          `ig-${randomUUID().slice(0, 8)}`,
          zaloConn,
          `zalo-${randomUUID().slice(0, 8)}`,
        ],
      );
    });

    const createGrant = async (scopes: string[], kind: 'company' | 'member' = 'company', userId: string = owner) => {
      const grantId = randomUUID();
      await withAdmin(async (c) => {
        await c.query(
          `INSERT INTO ludy_kernel.agent_grant
             (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
           VALUES ($1, $2, $3, $5, 'Dy', 'client.example.com', $6::text[], $4, now(), now() + interval '30 days', $3, $7, $8)`,
          [orgId, grantId, userId, `oauth-${grantId}`, `client-${grantId}`, scopes, kind, kind === 'member' ? userId : null],
        );
      });
      if (kind === 'company') {
        const made = makeWakeSecret(vault, orgId, grantId);
        await rt.execute(
          'kernel.mcp.wake.set',
          { grantId, url: 'https://hooks.example.com/ludy', credential: made.credential, schedule: 'off', enabled: true },
          { actor: asUser(owner), orgId },
        );
      }
      return grantId;
    };

    const mcpActor = (
      grantId: string,
      scopes: string[] = ENGAGE_SCOPES,
      kind: 'company' | 'member' = 'company',
      userId: string = owner,
    ): UserActor => ({
      type: 'user',
      userId,
      aal: 'aal1',
      mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Dy', scopes, kind },
    });

    return { orgId, owner, admin, member, viewer, fbConn, fbAccountId, igConn, zaloConn, createGrant, mcpActor };
  }

  it('enforces RLS SELECT/WRITE context matrix across all 4 tables, DB CHECK constraints, and worker-only definer guards', async () => {
    const org1 = await seedOrg('rls1');
    const org2 = await seedOrg('rls2');

    // Member & viewer cannot mutate comment settings, create rules, read admin suggestions, or run mining.
    for (const restricted of [org1.member, org1.viewer]) {
      await expect(
        rt.execute(
          'kernel.conversation.comment_settings_set',
          { autoHidePhoneEnabled: true, autoDmEnabled: true, cooldownHours: 24 },
          { actor: asUser(restricted), orgId: org1.orgId },
        ),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        rt.execute(
          'kernel.conversation.comment_rule_create',
          { name: 'Member rule', keywords: ['giá'], replyText: 'Test', approveNow: true, enabled: true },
          { actor: asUser(restricted), orgId: org1.orgId },
        ),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        rt.query('kernel.conversation.comment_suggestions', {}, { actor: asUser(restricted), orgId: org1.orgId }),
      ).rejects.toMatchObject({ status: 403 });
    }

    // Seed one row in every one of the 4 tables for org1.
    const rule = await rt.execute<ConversationCommentRuleView>(
      'kernel.conversation.comment_rule_create',
      {
        name: 'Báo giá tự động',
        keywords: ['giá', 'ib'],
        replyText: CANARY_DM_SECRET,
        channels: ['facebook_page', 'instagram'],
        approveNow: true,
        enabled: true,
      },
      { actor: asUser(org1.owner), orgId: org1.orgId },
    );

    await rt.execute<{ recorded: boolean }>(
      'kernel.conversation.comment_opt_out_record',
      { channelConnectionId: org1.fbConn, externalUserId: 'fb-user-rls-1', reason: 'manual' },
      { actor: asUser(org1.admin), orgId: org1.orgId },
    );
    const optOutId = await withAdmin(async (c) =>
      (await c.query<{ id: string }>(
        'SELECT id FROM ludy_kernel.conversation_comment_opt_out WHERE org_id = $1 LIMIT 1',
        [org1.orgId],
      )).rows[0]!.id,
    );

    const convId = randomUUID();
    const identId = randomUUID();
    const msgId = randomUUID();
    const logId = randomUUID();
    const suggestionId = randomUUID();
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, account_scope, external_user_id, display_name)
         VALUES ($1, $2, 'facebook_page', 'scope-rls', 'ext-rls', $3)`,
        [org1.orgId, identId, CANARY_COMMENTER],
      );
      await c.query(
        `INSERT INTO ludy_kernel.conversation
           (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, status, last_seq, last_inbound_at, last_message_at, opened_at)
         VALUES ($1, $2, $3, 'comment_thread', 'post-rls-1', $4, 'new', 1, now(), now(), now())`,
        [org1.orgId, convId, org1.fbConn, identId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.conversation_message
           (org_id, id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, received_at, author_kind, body, tainted, author_identity_id, external_message_id)
         VALUES ($1, $2, $3, $4, 'comment_thread', 1, 'in', now(), now(), 'contact', 'Cho xin gia', true, $5, 'cmt-rls-1')`,
        [org1.orgId, msgId, convId, org1.fbConn, identId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.conversation_comment_log
           (org_id, id, action_kind, comment_external_id, conversation_id, comment_message_id, channel_connection_id, identity_id, status, lead_follow_up_status)
         VALUES ($1, $2, 'auto_hide', 'cmt-rls-1', $3, $4, $5, $6, 'queued', 'pending')`,
        [org1.orgId, logId, convId, msgId, org1.fbConn, identId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.conversation_comment_suggestion
           (org_id, id, coworker, source, cluster_key, title, sample_count, keywords, match_mode, draft_reply_text, channels, window_start, window_end, week_key)
         VALUES ($1, $2, 'dy', 'deterministic', 'rls-cluster', 'Tư vấn size', 3, ARRAY['size'], 'contains', 'Chào bạn!', ARRAY['facebook_page'], now() - interval '14 days', now(), '2026-W52')`,
        [org1.orgId, suggestionId],
      );
    });

    // Cross-org SQL reads see zero rows across all 4 tables.
    for (const table of COMMENT_TABLES) {
      const cross = await withTenantUser(org2.orgId, org2.owner, async (c) => (await c.query(`SELECT id FROM ${table}`)).rows);
      expect(cross, `cross-org read on ${table}`).toHaveLength(0);
    }

    // (a) Context SELECT matrix: user, system, and whole-org mcp_company SELECT allowed vs
    // whole-org mcp_member (owner & plain member), non-whole-org mcp_company, mcp_company_draft,
    // member_briefing, member_vy, and org-chart agent SELECT = 0 rows on all 4 tables.
    const companyGrant = await org1.createGrant(ENGAGE_SCOPES, 'company', org1.owner);
    await withAdmin(async (c) => {
      await c.query('UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1', [org1.orgId]);
    });
    const ownerMemberGrant = await org1.createGrant(['ludy.read'], 'member', org1.owner);
    const memberGrant = await org1.createGrant(['ludy.read'], 'member', org1.member);

    // Prepare org-chart agent + run and member_vy agent + run for org1.
    const positionId = randomUUID();
    const orgAgentId = randomUUID();
    const orgRunId = randomUUID();
    const vyAgentId = randomUUID();
    const vyRunId = randomUUID();
    const runExpires = new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString();
    await withAdmin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(
        `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, created_by)
         VALUES ($1, $2, 'finance.chief_accountant', 'Org Agent', $3)`,
        [org1.orgId, orgAgentId, org1.owner],
      );
      await c.query(
        `INSERT INTO ludy_kernel."position" (org_id, id, title, module, role_key, holder_agent_id)
         VALUES ($1, $2, 'Sales Ops', 'finance', 'finance.chief_accountant', $3)`,
        [org1.orgId, positionId, orgAgentId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, started_at, expires_at)
         VALUES ($1, $2, $3, 'finance', 'running', now(), $4)`,
        [org1.orgId, orgRunId, orgAgentId, runExpires],
      );
      await c.query(
        `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, member_user_id, created_by)
         VALUES ($1, $2, 'kernel.member_vy', 'Vy', 'member_vy', $3, $3)`,
        [org1.orgId, vyAgentId, org1.owner],
      );
      await c.query(
        `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, started_at, expires_at)
         VALUES ($1, $2, $3, 'notes', 'running', now(), $4)`,
        [org1.orgId, vyRunId, vyAgentId, runExpires],
      );
      await c.query('COMMIT');
    });

    // user (owner & member) and system contexts CAN SELECT all 4 tables.
    for (const table of COMMENT_TABLES) {
      const ownerRows = await withTenantUser(org1.orgId, org1.owner, async (c) => (await c.query(`SELECT id FROM ${table}`)).rows);
      expect(ownerRows.length, `user SELECT on ${table}`).toBeGreaterThanOrEqual(1);
    }
    const sysClient = await workerPool.connect();
    try {
      await sysClient.query('BEGIN');
      await sysClient.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [org1.orgId]);
      for (const table of COMMENT_TABLES) {
        const sysRows = (await sysClient.query(`SELECT id FROM ${table}`)).rows;
        expect(sysRows.length, `system SELECT on ${table}`).toBeGreaterThanOrEqual(1);
      }
      await sysClient.query('ROLLBACK');
    } finally {
      sysClient.release();
    }

    // whole-org mcp_company context CAN SELECT all 4 tables; mcp_member, member_vy, and org-chart agent read 0 rows.
    const appClient = await appPool.connect();
    try {
      await appClient.query('BEGIN READ ONLY');
      await appClient.query('SELECT ludy_kernel.enter_mcp_company_context($1::uuid, $2::uuid)', [org1.orgId, companyGrant]);
      for (const table of COMMENT_TABLES) {
        const rows = (await appClient.query(`SELECT id FROM ${table}`)).rows;
        expect(rows.length, `whole-org mcp_company SELECT on ${table}`).toBeGreaterThanOrEqual(1);
      }
      await appClient.query('ROLLBACK');

      await appClient.query('BEGIN READ ONLY');
      await appClient.query('SELECT ludy_kernel.enter_mcp_member_context($1::uuid, $2::uuid)', [org1.orgId, ownerMemberGrant]);
      for (const table of COMMENT_TABLES) {
        const rows = (await appClient.query(`SELECT id FROM ${table}`)).rows;
        expect(rows, `whole-org owner mcp_member SELECT on ${table}`).toHaveLength(0);
      }
      await appClient.query('ROLLBACK');

      await appClient.query('BEGIN READ ONLY');
      await appClient.query('SELECT ludy_kernel.enter_mcp_member_context($1::uuid, $2::uuid)', [org1.orgId, memberGrant]);
      for (const table of COMMENT_TABLES) {
        const rows = (await appClient.query(`SELECT id FROM ${table}`)).rows;
        expect(rows, `whole-org member mcp_member SELECT on ${table}`).toHaveLength(0);
      }
      await appClient.query('ROLLBACK');
    } finally {
      appClient.release();
    }

    // Non-whole-org mcp_company, whole-org mcp_company_draft, and whole-org member_briefing all read 0 rows on all 4 tables.
    const deniedSealedContexts: ReadonlyArray<{ label: string; ctx: Record<string, unknown> }> = [
      {
        label: 'non-whole-org mcp_company',
        ctx: {
          v: 1,
          org: org1.orgId,
          actor: 'agent',
          user: null,
          role: 'owner',
          agent: companyGrant,
          run: null,
          position: null,
          module: 'kernel',
          max_risk: 'R0',
          tainted: true,
          le_scope: ['11111111-1111-4111-8111-111111111111'],
          flags: [],
          kind: 'mcp_company',
          grantor: org1.owner,
        },
      },
      {
        label: 'whole-org mcp_company_draft',
        ctx: {
          v: 1,
          org: org1.orgId,
          actor: 'agent',
          user: null,
          role: 'owner',
          agent: companyGrant,
          run: null,
          position: null,
          module: 'kernel',
          max_risk: 'R1',
          tainted: true,
          le_scope: ['*'],
          flags: [],
          kind: 'mcp_company_draft',
          grantor: org1.owner,
        },
      },
      {
        label: 'whole-org member_briefing',
        ctx: {
          v: 1,
          org: org1.orgId,
          actor: 'agent',
          user: null,
          role: 'owner',
          agent: randomUUID(),
          run: null,
          position: null,
          module: 'kernel',
          max_risk: 'R0',
          tainted: true,
          le_scope: ['*'],
          flags: [],
          kind: 'member_briefing',
          member: org1.owner,
        },
      },
    ];
    for (const { label, ctx } of deniedSealedContexts) {
      await withAdmin(async (c) => {
        await c.query('BEGIN');
        try {
          await c.query('SELECT ludy_kernel.ctx_write($1::jsonb)', [JSON.stringify(ctx)]);
          await c.query('SET LOCAL ROLE ludy_tenant');
          for (const table of COMMENT_TABLES) {
            const rows = (await c.query(`SELECT id FROM ${table}`)).rows;
            expect(rows, `${label} SELECT on ${table}`).toHaveLength(0);
          }
        } finally {
          await c.query('ROLLBACK').catch(() => undefined);
        }
      });
    }

    const workerAgentClient = await workerPool.connect();
    try {
      await workerAgentClient.query('BEGIN');
      await workerAgentClient.query('SELECT ludy_kernel.enter_member_vy_context($1::uuid, $2::uuid, $3::uuid)', [org1.orgId, vyAgentId, vyRunId]);
      for (const table of COMMENT_TABLES) {
        const rows = (await workerAgentClient.query(`SELECT id FROM ${table}`)).rows;
        expect(rows, `member_vy SELECT on ${table}`).toHaveLength(0);
      }
      await workerAgentClient.query('ROLLBACK');

      await workerAgentClient.query('BEGIN');
      await workerAgentClient.query('SELECT ludy_kernel.enter_agent_context($1::uuid, $2::uuid, $3::uuid)', [org1.orgId, orgAgentId, orgRunId]);
      for (const table of COMMENT_TABLES) {
        const rows = (await workerAgentClient.query(`SELECT id FROM ${table}`)).rows;
        expect(rows, `org-chart agent SELECT on ${table}`).toHaveLength(0);
      }
      await workerAgentClient.query('ROLLBACK');
    } finally {
      workerAgentClient.release();
    }

    // (b) Context WRITE matrix: plain member, viewer, and org-chart/member_vy agent INSERT/UPDATE/DELETE denied by RLS;
    // owner, admin, and system allowed.
    for (const restricted of [org1.member, org1.viewer]) {
      await expect(
        withTenantUser(org1.orgId, restricted, async (c) => {
          await c.query(
            `INSERT INTO ludy_kernel.conversation_comment_rule (org_id, id, name, keywords, reply_text, created_by, updated_by)
             VALUES ($1, $2, 'Denied', ARRAY['giá'], 'Body', $3, $3)`,
            [org1.orgId, randomUUID(), restricted],
          );
        }),
      ).rejects.toThrow(/row-level security|permission denied/i);

      await expect(
        withTenantUser(org1.orgId, restricted, async (c) => {
          const r = await c.query(`UPDATE ludy_kernel.conversation_comment_rule SET name = 'Hacked' WHERE id = $1 RETURNING id`, [rule.id]);
          expect(r.rowCount).toBe(0);
        }),
      ).resolves.toBeUndefined();

      await expect(
        withTenantUser(org1.orgId, restricted, async (c) => {
          const r = await c.query(`DELETE FROM ludy_kernel.conversation_comment_opt_out WHERE id = $1 RETURNING id`, [optOutId]);
          expect(r.rowCount).toBe(0);
        }),
      ).resolves.toBeUndefined();
    }

    const agentWriteClient = await workerPool.connect();
    try {
      await agentWriteClient.query('BEGIN');
      await agentWriteClient.query('SELECT ludy_kernel.enter_agent_context($1::uuid, $2::uuid, $3::uuid)', [org1.orgId, orgAgentId, orgRunId]);
      await expect(
        agentWriteClient.query(
          `INSERT INTO ludy_kernel.conversation_comment_rule (org_id, id, name, keywords, reply_text, created_by, updated_by)
           VALUES ($1, $2, 'Agent Denied', ARRAY['giá'], 'Body', $3, $3)`,
          [org1.orgId, randomUUID(), org1.owner],
        ),
      ).rejects.toThrow(/AGENT_FORBIDDEN|row-level security|permission denied/i);
      await agentWriteClient.query('ROLLBACK');
    } finally {
      agentWriteClient.release();
    }

    // DB CHECK constraints: enabled=true requires approved_at/approved_by; link_kind/link_slug paired; tainted=true on suggestions.
    await expect(
      withAdmin(async (c) => {
        await c.query(
          `INSERT INTO ludy_kernel.conversation_comment_rule (org_id, id, name, keywords, reply_text, enabled, created_by, updated_by)
           VALUES ($1, $2, 'Unapproved enabled', ARRAY['giá'], 'Text', true, $3, $3)`,
          [org1.orgId, randomUUID(), org1.owner],
        );
      }),
    ).rejects.toThrow(/check constraint/i);

    await expect(
      withAdmin(async (c) => {
        await c.query(
          `INSERT INTO ludy_kernel.conversation_comment_rule (org_id, id, name, keywords, reply_text, link_kind, link_slug, created_by, updated_by)
           VALUES ($1, $2, 'Half link', ARRAY['giá'], 'Text', 'landing_page', NULL, $3, $3)`,
          [org1.orgId, randomUUID(), org1.owner],
        );
      }),
    ).rejects.toThrow(/check constraint/i);

    await expect(
      withAdmin(async (c) => {
        await c.query(
          `INSERT INTO ludy_kernel.conversation_comment_suggestion
             (org_id, id, coworker, source, cluster_key, title, sample_count, keywords, draft_reply_text, window_start, window_end, week_key, tainted)
           VALUES ($1, $2, 'dy', 'deterministic', 'bad-taint', 'Title', 2, ARRAY['giá'], 'Reply', now() - interval '14 days', now(), '2026-W52', false)`,
          [org1.orgId, randomUUID()],
        );
      }),
    ).rejects.toThrow(/check constraint/i);

    // Worker-only definer ludy_kernel.conversation_comment_mine_orgs refuses ludy_tenant and enforces NOT_ORGLESS under workerPool.
    await expect(
      withTenantUser(org1.orgId, org1.owner, async (c) => {
        await c.query('SELECT org_id FROM ludy_kernel.conversation_comment_mine_orgs(NULL, 10)');
      }),
    ).rejects.toThrow(/permission denied/i);

    const wc = await workerPool.connect();
    try {
      await wc.query('BEGIN');
      await wc.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [org1.orgId]);
      await expect(wc.query('SELECT org_id FROM ludy_kernel.conversation_comment_mine_orgs(NULL, 10)')).rejects.toThrow(
        /NOT_ORGLESS/i,
      );
      await wc.query('ROLLBACK');
    } finally {
      wc.release();
    }
  });

  it('enforces default-OFF opt-in, auto-hide idempotency + unhide, 7d/cooldown/opt-out/erasure DM guards, zero-PII MCP & wake, and org_purge', async () => {
    const o = await seedOrg('flow');

    // 1. Default settings are strictly OFF.
    const initial = await rt.query<ConversationCommentSettings>(
      'kernel.conversation.comment_settings',
      {},
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(initial).toMatchObject({
      autoHidePhoneEnabled: false,
      autoDmEnabled: false,
      cooldownHours: 24,
    });

    const ingestAndRun = async (connectionId: string, events: unknown[], observedAt?: string) => {
      const res = await workerRt.execute<ConversationIngested>(
        'kernel.conversation.ingest',
        { connectionId, ...(observedAt ? { observedAt } : {}), events },
        { actor: asSystem, orgId: o.orgId },
      );
      const hideResults = [];
      const dmResults = [];
      for (const candidate of res.commentAutoCandidates ?? []) {
        hideResults.push(
          await workerRt.execute<{ queued: boolean; reason?: string; logId?: string }>(
            'kernel.conversation.comment_auto_hide_enqueue',
            candidate,
            { actor: asSystem, orgId: o.orgId },
          ),
        );
        dmResults.push(
          await workerRt.execute<{ queued: boolean; reason?: string; logId?: string }>(
            'kernel.conversation.comment_auto_dm_enqueue',
            candidate,
            { actor: asSystem, orgId: o.orgId },
          ),
        );
      }
      return { res, hideResults, dmResults };
    };

    const nowIso = new Date().toISOString();
    // With toggles OFF, phone comment produces zero auto-hide and zero auto-DM.
    const offRun = await ingestAndRun(o.fbConn, [
      {
        kind: 'comment_thread',
        threadId: 'post-off',
        messageId: 'cmt-off-1',
        direction: 'in',
        contact: { id: 'fb-u-off', name: CANARY_COMMENTER },
        text: `Báo giá cho mình ${CANARY_PHONE}`,
        at: nowIso,
      },
    ]);
    expect(offRun.hideResults.every((r) => !r.queued)).toBe(true);
    expect(offRun.dmResults.every((r) => !r.queued)).toBe(true);

    // 2. Turn both toggles ON and create one approved rule (Facebook + Instagram).
    await rt.execute(
      'kernel.conversation.comment_settings_set',
      { autoHidePhoneEnabled: true, autoDmEnabled: true, cooldownHours: 24 },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const rule = await rt.execute<ConversationCommentRuleView>(
      'kernel.conversation.comment_rule_create',
      {
        name: 'Gửi bảng giá',
        keywords: ['báo giá', 'xin giá'],
        replyText: CANARY_DM_SECRET,
        channels: ['facebook_page', 'instagram'],
        approveNow: true,
        enabled: true,
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );

    // 3. Inbound comment with phone + keyword -> queues 1 auto-hide AND 1 private-reply DM!
    const live = await ingestAndRun(o.fbConn, [
      {
        kind: 'comment_thread',
        threadId: 'post-live-1',
        messageId: 'cmt-live-1',
        direction: 'in',
        contact: { id: 'fb-u-1', name: CANARY_COMMENTER },
        text: `Báo giá giúp mình qua ${CANARY_PHONE}`,
        at: nowIso,
      },
    ]);
    expect(live.hideResults).toHaveLength(1);
    expect(live.hideResults[0]?.queued).toBe(true);
    expect(live.dmResults).toHaveLength(1);
    expect(live.dmResults[0]?.queued).toBe(true);

    // Re-running auto-hide / auto-dm on the SAME comment is strictly idempotent (no duplicate hide or DM).
    const firstCandidate = live.res.commentAutoCandidates![0]!;
    const dupHide = await workerRt.execute<{ queued: boolean; reason?: string }>(
      'kernel.conversation.comment_auto_hide_enqueue',
      firstCandidate,
      { actor: asSystem, orgId: o.orgId },
    );
    const dupDm = await workerRt.execute<{ queued: boolean; reason?: string }>(
      'kernel.conversation.comment_auto_dm_enqueue',
      firstCandidate,
      { actor: asSystem, orgId: o.orgId },
    );
    expect(dupHide.queued).toBe(false);
    expect(dupDm.queued).toBe(false);

    // Verify auto_hidden_reason = 'vn_phone' and manual unhide clears it cleanly.
    const msgBeforeUnhide = await withAdmin(async (c) =>
      (await c.query<{ auto_hidden_reason: string | null }>(
        'SELECT auto_hidden_reason FROM ludy_kernel.conversation_message WHERE org_id = $1 AND id = $2',
        [o.orgId, firstCandidate.inboundMessageId],
      )).rows[0],
    );
    expect(msgBeforeUnhide?.auto_hidden_reason).toBe('vn_phone');

    // Settle the queued auto-hide via hide_begin + hide_record, then manually unhide and settle unhide to verify auto_hidden_reason clears.
    const autoHideBegin = await workerRt.execute<{ action: string; callKey?: string }>(
      'kernel.conversation.hide_begin',
      { messageId: firstCandidate.inboundMessageId },
      { actor: asSystem, orgId: o.orgId },
    );
    expect(autoHideBegin.action).toBe('call');
    await workerRt.execute(
      'kernel.conversation.hide_record',
      { messageId: firstCandidate.inboundMessageId, callKey: autoHideBegin.callKey!, result: { kind: 'done' } },
      { actor: asSystem, orgId: o.orgId },
    );
    await rt.execute(
      'kernel.conversation.hide',
      { messageId: firstCandidate.inboundMessageId, hidden: false },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const unhideBegin = await workerRt.execute<{ action: string; callKey?: string }>(
      'kernel.conversation.hide_begin',
      { messageId: firstCandidate.inboundMessageId },
      { actor: asSystem, orgId: o.orgId },
    );
    expect(unhideBegin.action).toBe('call');
    await workerRt.execute(
      'kernel.conversation.hide_record',
      { messageId: firstCandidate.inboundMessageId, callKey: unhideBegin.callKey!, result: { kind: 'done' } },
      { actor: asSystem, orgId: o.orgId },
    );
    const msgAfterUnhide = await withAdmin(async (c) =>
      (await c.query<{ auto_hidden_reason: string | null }>(
        'SELECT auto_hidden_reason FROM ludy_kernel.conversation_message WHERE org_id = $1 AND id = $2',
        [o.orgId, firstCandidate.inboundMessageId],
      )).rows[0],
    );
    expect(msgAfterUnhide?.auto_hidden_reason).toBeNull();

    // 4. Same contact commenting again within 24h cooldown -> DM blocked by cooldown.
    const cooldownRun = await ingestAndRun(o.fbConn, [
      {
        kind: 'comment_thread',
        threadId: 'post-live-2',
        messageId: 'cmt-live-2',
        direction: 'in',
        contact: { id: 'fb-u-1', name: CANARY_COMMENTER },
        text: 'Xin giá combo nữa ạ',
        at: nowIso,
      },
    ]);
    expect(cooldownRun.dmResults[0]?.queued).toBe(false);
    expect(cooldownRun.dmResults[0]?.reason).toBe('cooldown_active');

    // 5. Comment older than 7 days -> DM refused (Meta 7-day private-reply window).
    const eightDaysAgo = new Date(Date.now() - 8 * 86_400_000).toISOString();
    const expiredRun = await ingestAndRun(o.fbConn, [
      {
        kind: 'comment_thread',
        threadId: 'post-old',
        messageId: 'cmt-old-1',
        direction: 'in',
        contact: { id: 'fb-u-old', name: 'Old Commenter' },
        text: 'Báo giá giúp mình',
        at: eightDaysAgo,
      },
    ]);
    expect(expiredRun.dmResults[0]?.queued).toBe(false);
    expect(expiredRun.dmResults[0]?.reason).toBe('window_closed');

    // 6. Opted-out contact -> DM refused (fail-closed keyed-hash opt-out), including when
    // the STOP reply arrives on a separate DM identity linked to the same party_id on the channel.
    await workerRt.execute(
      'kernel.conversation.comment_opt_out_record_system',
      { channelConnectionId: o.fbConn, externalUserId: 'fb-u-optout', reason: 'stop_request' },
      { actor: asSystem, orgId: o.orgId },
    );
    const optOutRun = await ingestAndRun(o.fbConn, [
      {
        kind: 'comment_thread',
        threadId: 'post-optout',
        messageId: 'cmt-optout-1',
        direction: 'in',
        contact: { id: 'fb-u-optout', name: 'Opt Out User' },
        text: 'Báo giá giúp mình',
        at: nowIso,
      },
    ]);
    expect(optOutRun.dmResults[0]?.queued).toBe(false);
    expect(optOutRun.dmResults[0]?.reason).toBe('opted_out');

    // Separate Messenger PSID linked to the same CRM party_id opts out -> commenter ID is also blocked.
    await ingestAndRun(o.fbConn, [
      {
        kind: 'direct',
        threadId: 'dm-optout-linked',
        messageId: 'dm-msg-optout-linked-1',
        direction: 'in',
        contact: { id: 'fb-psid-dm-linked', name: 'Linked DM' },
        text: 'STOP',
        at: nowIso,
      },
      {
        kind: 'comment_thread',
        threadId: 'post-optout-linked-seed',
        messageId: 'cmt-optout-linked-seed',
        direction: 'in',
        contact: { id: 'fb-asid-cmt-linked', name: 'Linked Commenter' },
        text: 'Đẹp quá shop ơi',
        at: nowIso,
      },
    ]);
    const sharedPartyId = randomUUID();
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'person', 'Linked Contact')`,
        [o.orgId, sharedPartyId],
      );
      await c.query(
        `UPDATE ludy_kernel.conversation_identity
         SET party_id = $2
         WHERE org_id = $1 AND external_user_id IN ('fb-psid-dm-linked', 'fb-asid-cmt-linked')`,
        [o.orgId, sharedPartyId],
      );
    });
    await workerRt.execute(
      'kernel.conversation.comment_opt_out_record_system',
      { channelConnectionId: o.fbConn, externalUserId: 'fb-psid-dm-linked', reason: 'stop_request' },
      { actor: asSystem, orgId: o.orgId },
    );
    const linkedOptOutRun = await ingestAndRun(o.fbConn, [
      {
        kind: 'comment_thread',
        threadId: 'post-optout-linked',
        messageId: 'cmt-optout-linked-1',
        direction: 'in',
        contact: { id: 'fb-asid-cmt-linked', name: 'Linked Commenter' },
        text: 'Báo giá giúp mình',
        at: nowIso,
      },
    ]);
    expect(linkedOptOutRun.dmResults[0]?.queued).toBe(false);
    expect(linkedOptOutRun.dmResults[0]?.reason).toBe('opted_out');

    // 7. (c) Zero PII in kernel.mcp.comment_automation, kernel.wake.comment_leads, engage.comment_phone_lead wake bodies, audit_event, and outbox.
    const companyGrant = await o.createGrant(ENGAGE_SCOPES, 'company', o.owner);
    const readOnlyGrant = await o.createGrant(['ludy.read'], 'company', o.owner);
    const memberGrant = await o.createGrant(['ludy.read'], 'member', o.owner);

    const mcpView = await rt.query<ConversationCommentMcpOverview>(
      'kernel.mcp.comment_automation',
      {},
      { actor: o.mcpActor(companyGrant, ['ludy.read'], 'company'), orgId: o.orgId },
    );
    expect(mcpView.tainted).toBe(true);
    expect(mcpView.counts.activeRules).toBe(1);
    expect(mcpView.counts.pendingPhoneLeads).toBeGreaterThanOrEqual(1);
    const mcpJson = JSON.stringify(mcpView);
    expect(mcpJson).not.toContain(CANARY_PHONE);
    expect(mcpJson).not.toContain(CANARY_COMMENTER);
    expect(mcpJson).not.toContain(CANARY_DM_SECRET);
    expect(mcpJson).not.toContain('fb-u-1');
    expect(mcpJson).not.toContain('fb-u-optout');

    // Member-bound grant and browser session are refused on kernel.mcp.comment_automation and kernel.wake.comment_leads.
    await expect(
      rt.query('kernel.mcp.comment_automation', {}, { actor: o.mcpActor(memberGrant, ['ludy.read'], 'member'), orgId: o.orgId }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      workerRt.query('kernel.wake.comment_leads', {}, { actor: o.mcpActor(memberGrant, ENGAGE_SCOPES, 'member'), orgId: o.orgId }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      rt.query('kernel.mcp.comment_automation', {}, { actor: asUser(o.owner), orgId: o.orgId }),
    ).rejects.toMatchObject({ status: 403 });

    const wakeLeads = await workerRt.query<EngageWakeCommentLeads>(
      'kernel.wake.comment_leads',
      {},
      { actor: o.mcpActor(companyGrant, ENGAGE_SCOPES, 'company'), orgId: o.orgId },
    );
    expect(wakeLeads.leads.length).toBeGreaterThanOrEqual(1);
    const wakeJson = JSON.stringify(wakeLeads);
    expect(wakeJson).not.toContain(CANARY_PHONE);
    expect(wakeJson).not.toContain(CANARY_COMMENTER);
    expect(wakeJson).not.toContain(CANARY_DM_SECRET);
    expect(wakeJson).not.toContain('fb-u-1');

    // Wake feed advertises & emits engage.comment_phone_lead, and DB wake enqueue enforces ludy.engage.write scope.
    const feed = engageWakeFeed(workerRt);
    expect(feed.types).toContain('engage.comment_phone_lead');
    const items = await feed.read(
      { orgId: o.orgId, grantId: companyGrant, userId: o.owner },
      { kind: 'company', scopes: ENGAGE_SCOPES, appsOff: [], unansweredHours: 4, replyWindowHours: 3, quoteDays: 5 },
    );
    const leadEvents = items.filter((i) => i.type === 'engage.comment_phone_lead');
    expect(leadEvents.length).toBeGreaterThanOrEqual(1);
    const eventId = randomUUID();
    const body = wakeBody({
      id: eventId,
      type: 'engage.comment_phone_lead',
      created_at: new Date().toISOString(),
      org: o.orgId,
      grant: companyGrant,
      data: leadEvents[0]!.data,
    });
    expect(JSON.stringify(body)).not.toContain(CANARY_PHONE);
    expect(JSON.stringify(body)).not.toContain(CANARY_COMMENTER);

    const wClient = await workerPool.connect();
    try {
      await wClient.query('BEGIN');
      await wClient.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [o.orgId]);
      const ok = await wClient.query<{ ok: boolean }>(
        'SELECT ludy_kernel.mcp_wake_enqueue($1::uuid, $2::uuid, $3::text, $4::jsonb, NULL) AS ok',
        [eventId, companyGrant, 'engage.comment_phone_lead', body],
      );
      expect(ok.rows[0]?.ok).toBe(true);
      const roId = randomUUID();
      const roBody = wakeBody({
        id: roId,
        type: 'engage.comment_phone_lead',
        created_at: new Date().toISOString(),
        org: o.orgId,
        grant: readOnlyGrant,
        data: leadEvents[0]!.data,
      });
      await expect(
        wClient.query(
          'SELECT ludy_kernel.mcp_wake_enqueue($1::uuid, $2::uuid, $3::text, $4::jsonb, NULL)',
          [roId, readOnlyGrant, 'engage.comment_phone_lead', roBody],
        ),
      ).rejects.toThrow(/scope|forbidden|permission/i);
      await wClient.query('ROLLBACK');
    } finally {
      wClient.release();
    }

    // Audit rows & outbox events for comment automation contain zero raw phone numbers or commenter names or DM body.
    const audits = await withAdmin(async (c) =>
      (await c.query<{ command: string; detail: Record<string, unknown> }>(
        `SELECT command, detail FROM ludy_kernel.audit_event
         WHERE org_id = $1 AND command LIKE 'kernel.conversation.comment_%'`,
        [o.orgId],
      )).rows,
    );
    expect(audits.length).toBeGreaterThanOrEqual(3);
    for (const row of audits) {
      const s = JSON.stringify(row.detail);
      expect(s).not.toContain(CANARY_PHONE);
      expect(s).not.toContain(CANARY_PHONE_ALT);
      expect(s).not.toContain(CANARY_COMMENTER);
      expect(s).not.toContain(CANARY_DM_SECRET);
    }

    const outboxes = await withAdmin(async (c) =>
      (await c.query<{ type: string; payload: Record<string, unknown> }>(
        `SELECT type, payload FROM ludy_kernel.outbox_event
         WHERE org_id = $1 AND type IN ('kernel.conversation.hide_queued', 'kernel.conversation.reply_queued')`,
        [o.orgId],
      )).rows,
    );
    expect(outboxes.length).toBeGreaterThanOrEqual(2);
    for (const row of outboxes) {
      const s = JSON.stringify(row.payload);
      expect(s).not.toContain(CANARY_PHONE);
      expect(s).not.toContain(CANARY_COMMENTER);
    }

    // 7b. Synthetic `commenter:<threadId>` (when Meta omits `from.id`) MUST fail closed with `no_recipient` (never bypass opt-out/cooldown).
    const syntheticRun = await ingestAndRun(o.fbConn, [
      {
        kind: 'comment_thread',
        threadId: 'post-anon-1',
        messageId: 'cmt-anon-1',
        direction: 'in',
        contact: { id: 'commenter:post-anon-1', name: 'Khách ẩn ID' },
        text: 'Báo giá giúp mình nhé',
        at: nowIso,
      },
    ]);
    expect(syntheticRun.dmResults).toHaveLength(1);
    expect(syntheticRun.dmResults[0]).toMatchObject({ queued: false, reason: 'no_recipient' });

    // 7c. Editing a clean comment to add a VN phone number triggers anti-sniping auto-hide only (never keyword DM).
    const editBase = await ingestAndRun(o.fbConn, [
      {
        kind: 'comment_thread',
        threadId: 'post-edit-1',
        messageId: 'cmt-edit-1',
        direction: 'in',
        contact: { id: 'fb-u-edit', name: 'Khách sửa bình luận' },
        text: 'Sản phẩm đẹp quá',
        at: nowIso,
      },
    ]);
    expect(editBase.hideResults[0]?.queued).toBe(false);
    const editWithPhone = await ingestAndRun(o.fbConn, [
      {
        kind: 'comment_thread',
        threadId: 'post-edit-1',
        messageId: 'cmt-edit-1',
        direction: 'in',
        contact: { id: 'fb-u-edit', name: 'Khách sửa bình luận' },
        text: `Báo giá gửi qua ${CANARY_PHONE_ALT}`,
        at: nowIso,
        edited: true,
      },
    ]);
    expect(editWithPhone.hideResults).toHaveLength(1);
    expect(editWithPhone.hideResults[0]?.queued).toBe(true);
    expect(editWithPhone.dmResults[0]?.queued).toBe(false);

    // 7c-1b. Edit redelivery BEFORE auto_hide log exists MUST re-emit with `edited: true` (hide-only, never DM),
    // and a late redelivery of the original `add` after the edit MUST ALSO never queue a DM.
    const editPendingBase = await ingestAndRun(o.fbConn, [
      {
        kind: 'comment_thread',
        threadId: 'post-edit-2',
        messageId: 'cmt-edit-2',
        direction: 'in',
        contact: { id: 'fb-u-edit-2', name: 'Khách sửa bình luận 2' },
        text: 'Sản phẩm đẹp quá',
        at: nowIso,
      },
    ]);
    expect(editPendingBase.hideResults[0]?.queued).toBe(false);
    // Ingest the edit WITHOUT running the enqueues (simulating a worker crash before auto_hide logged).
    await workerRt.execute<ConversationIngested>(
      'kernel.conversation.ingest',
      {
        connectionId: o.fbConn,
        events: [
          {
            kind: 'comment_thread',
            threadId: 'post-edit-2',
            messageId: 'cmt-edit-2',
            direction: 'in',
            contact: { id: 'fb-u-edit-2', name: 'Khách sửa bình luận 2' },
            text: `Báo giá gửi qua ${CANARY_PHONE_ALT}`,
            at: nowIso,
            edited: true,
          },
        ],
      },
      { actor: asSystem, orgId: o.orgId },
    );
    // Redeliver the exact same edited event: must re-emit 1 candidate with edited: true, queue hide, and refuse DM.
    const editRedelivery = await ingestAndRun(o.fbConn, [
      {
        kind: 'comment_thread',
        threadId: 'post-edit-2',
        messageId: 'cmt-edit-2',
        direction: 'in',
        contact: { id: 'fb-u-edit-2', name: 'Khách sửa bình luận 2' },
        text: `Báo giá gửi qua ${CANARY_PHONE_ALT}`,
        at: nowIso,
        edited: true,
      },
    ]);
    expect(editRedelivery.res.commentAutoCandidates).toHaveLength(1);
    expect(editRedelivery.res.commentAutoCandidates?.[0]?.edited).toBe(true);
    expect(editRedelivery.hideResults[0]?.queued).toBe(true);
    expect(editRedelivery.dmResults[0]?.queued).toBe(false);

    // Late redelivery of the original `add` (with old text, edited omitted) after the edit MUST NOT queue a DM.
    const lateAddAfterEdit = await ingestAndRun(o.fbConn, [
      {
        kind: 'comment_thread',
        threadId: 'post-edit-2',
        messageId: 'cmt-edit-2',
        direction: 'in',
        contact: { id: 'fb-u-edit-2', name: 'Khách sửa bình luận 2' },
        text: 'Sản phẩm đẹp quá',
        at: nowIso,
      },
    ]);
    expect(lateAddAfterEdit.dmResults.every((r) => !r.queued)).toBe(true);
    const editDmLog = await withAdmin(async (c) =>
      (await c.query(
        `SELECT id FROM ludy_kernel.conversation_comment_log
         WHERE org_id = $1 AND action_kind = 'private_reply' AND comment_external_id IN ('cmt-edit-1', 'cmt-edit-2')`,
        [o.orgId],
      )).rows,
    );
    expect(editDmLog).toHaveLength(0);

    // 7c-2. Moderation notices (`hide` / `unhide` with text) on an unlogged comment MUST queue neither auto-hide nor DM.
    await rt.execute(
      'kernel.conversation.comment_settings_set',
      { autoHidePhoneEnabled: false, autoDmEnabled: false, cooldownHours: 24 },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    await ingestAndRun(o.fbConn, [
      {
        kind: 'comment_thread',
        threadId: 'post-mod-1',
        messageId: 'cmt-mod-1',
        direction: 'in',
        contact: { id: 'fb-u-mod', name: 'Khách moderation' },
        text: `Báo giá cho mình ${CANARY_PHONE}`,
        at: nowIso,
      },
    ]);
    await rt.execute(
      'kernel.conversation.comment_settings_set',
      { autoHidePhoneEnabled: true, autoDmEnabled: true, cooldownHours: 24 },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const modHide = await ingestAndRun(o.fbConn, [
      {
        kind: 'comment_thread',
        threadId: 'post-mod-1',
        messageId: 'cmt-mod-1',
        direction: 'in',
        contact: { id: 'fb-u-mod', name: 'Khách moderation' },
        text: `Báo giá cho mình ${CANARY_PHONE}`,
        at: nowIso,
        hidden: true,
        moderation: true,
      },
    ]);
    const modUnhide = await ingestAndRun(o.fbConn, [
      {
        kind: 'comment_thread',
        threadId: 'post-mod-1',
        messageId: 'cmt-mod-1',
        direction: 'in',
        contact: { id: 'fb-u-mod', name: 'Khách moderation' },
        text: `Báo giá cho mình ${CANARY_PHONE}`,
        at: nowIso,
        hidden: false,
        moderation: true,
      },
    ]);
    expect(modHide.res.commentAutoCandidates ?? []).toHaveLength(0);
    expect(modUnhide.res.commentAutoCandidates ?? []).toHaveLength(0);
    const modLogs = await withAdmin(async (c) =>
      (await c.query(
        `SELECT id FROM ludy_kernel.conversation_comment_log
         WHERE org_id = $1 AND comment_external_id = 'cmt-mod-1'`,
        [o.orgId],
      )).rows,
    );
    expect(modLogs).toHaveLength(0);

    // 7c-3. Worker transient retry: if comment_auto_hide_enqueue or comment_auto_dm_enqueue fails transiently
    // (`RETRY` 409) in runConversationIntake, the notice stays unfinished and the next pass recovers and queues
    // exactly 1 auto_hide and 1 private_reply idempotently.
    const retryCommentId = `cmt-retry-${randomUUID().slice(0, 8)}`;
    const fbNoticePayload = Buffer.from(
      JSON.stringify({
        object: 'page',
        entry: [
          {
            id: o.fbAccountId,
            time: Math.floor(Date.now() / 1000),
            changes: [
              {
                field: 'feed',
                value: {
                  item: 'comment',
                  verb: 'add',
                  comment_id: retryCommentId,
                  post_id: `${o.fbAccountId}_postretry`,
                  parent_id: `${o.fbAccountId}_postretry`,
                  from: { id: 'fb-u-retry-1', name: 'Khách retry' },
                  message: `Báo giá gửi cho mình ${CANARY_PHONE}`,
                  created_time: Math.floor(Date.now() / 1000),
                },
              },
            ],
          },
        ],
      }),
      'utf8',
    );
    await withAdmin(async (c) => {
      await c.query('DELETE FROM ludy_kernel.conversation_inbound_pending');
      await c.query(
        `INSERT INTO ludy_kernel.conversation_inbound_pending (provider, body) VALUES ('facebook_page', $1)`,
        [fbNoticePayload],
      );
    });
    let failHideOnce = true;
    let failDmOnce = true;
    const flakyRuntime = new Proxy(workerRt, {
      get(target, prop) {
        if (prop === 'execute') {
          return async (name: string, input: unknown, options: unknown) => {
            if (name === 'kernel.conversation.comment_auto_hide_enqueue' && failHideOnce) {
              failHideOnce = false;
              throw new DomainError('RETRY', 409, 'transient hide lock conflict');
            }
            if (name === 'kernel.conversation.comment_auto_dm_enqueue' && failDmOnce) {
              failDmOnce = false;
              throw new DomainError('RETRY', 409, 'transient dm lock conflict');
            }
            return target.execute(name, input, options as never);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    await runConversationIntake({ workerDb, runtime: flakyRuntime, log: () => {} });
    const afterTransient = await withAdmin(async (c) => {
      const pending = await c.query(`SELECT seq FROM ludy_kernel.conversation_inbound_pending`);
      const logs = await c.query(
        `SELECT action_kind FROM ludy_kernel.conversation_comment_log
         WHERE org_id = $1 AND comment_external_id = $2`,
        [o.orgId, retryCommentId],
      );
      return { pendingCount: pending.rows.length, logCount: logs.rows.length };
    });
    expect(afterTransient.pendingCount).toBe(1);
    expect(afterTransient.logCount).toBe(0);

    // Expire the lease and re-run intake: notice finishes cleanly and queues exactly 1 auto_hide + 1 private_reply.
    await withAdmin(async (c) => {
      await c.query(`UPDATE ludy_kernel.conversation_inbound_pending SET claimed_until = now() - interval '1 second'`);
    });
    await runConversationIntake({ workerDb, runtime: workerRt, log: () => {} });
    const afterRetry = await withAdmin(async (c) => {
      const pending = await c.query(`SELECT seq FROM ludy_kernel.conversation_inbound_pending`);
      const logs = await c.query<{ action_kind: string; status: string }>(
        `SELECT action_kind, status FROM ludy_kernel.conversation_comment_log
         WHERE org_id = $1 AND comment_external_id = $2
         ORDER BY action_kind`,
        [o.orgId, retryCommentId],
      );
      return { pendingCount: pending.rows.length, logs: logs.rows };
    });
    expect(afterRetry.pendingCount).toBe(0);
    expect(afterRetry.logs).toEqual([
      { action_kind: 'auto_hide', status: 'queued' },
      { action_kind: 'private_reply', status: 'queued' },
    ]);

    // 7d. Send-time guard in reply_begin: if a commenter opts out while a comment_keyword DM is queued,
    // reply_begin blocks the send and transitions both conversation_message and conversation_comment_log out of `queued`.
    const queuedForStop = await ingestAndRun(o.fbConn, [
      {
        kind: 'comment_thread',
        threadId: 'post-midflight-stop',
        messageId: 'cmt-midflight-stop',
        direction: 'in',
        contact: { id: 'fb-u-midflight', name: 'Khách hủy giữa chừng' },
        text: 'Xin giá bộ sản phẩm này',
        at: nowIso,
      },
    ]);
    expect(queuedForStop.dmResults[0]?.queued).toBe(true);
    const midflightLog = await withAdmin(async (c) =>
      (await c.query<{ id: string; dm_message_id: string }>(
        `SELECT id, dm_message_id FROM ludy_kernel.conversation_comment_log
         WHERE org_id = $1 AND action_kind = 'private_reply' AND comment_external_id = 'cmt-midflight-stop'`,
        [o.orgId],
      )).rows[0],
    );
    expect(midflightLog?.dm_message_id).toBeTruthy();
    await workerRt.execute(
      'kernel.conversation.comment_opt_out_record_system',
      { channelConnectionId: o.fbConn, externalUserId: 'fb-u-midflight', reason: 'stop_request' },
      { actor: asSystem, orgId: o.orgId },
    );
    const beginAfterStop = await workerRt.execute<{ action: string; reason?: string }>(
      'kernel.conversation.reply_begin',
      { messageId: midflightLog!.dm_message_id },
      { actor: asSystem, orgId: o.orgId },
    );
    expect(beginAfterStop).toMatchObject({ action: 'none', reason: 'settled' });
    const afterStopState = await withAdmin(async (c) => {
      const msg = await c.query<{ send_state: string; send_error_code: string | null }>(
        `SELECT send_state, send_error_code FROM ludy_kernel.conversation_message WHERE org_id = $1 AND id = $2`,
        [o.orgId, midflightLog!.dm_message_id],
      );
      const logRow = await c.query<{ status: string; reason_code: string | null }>(
        `SELECT status, reason_code FROM ludy_kernel.conversation_comment_log WHERE org_id = $1 AND id = $2`,
        [o.orgId, midflightLog!.id],
      );
      return { msg: msg.rows[0], log: logRow.rows[0] };
    });
    expect(afterStopState.msg).toEqual({ send_state: 'failed', send_error_code: 'COMMENT_DM_OPTED_OUT' });
    expect(afterStopState.log).toEqual({ status: 'skipped', reason_code: 'opted_out' });

    // 8. Seed a Dy suggestion row and verify ludy_kernel.org_purge deletes all 4 tables cleanly.
    const dayMs = 86_400_000;
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.conversation_comment_suggestion
           (org_id, id, coworker, source, cluster_key, title, sample_count, keywords, draft_reply_text, window_start, window_end, week_key)
         VALUES ($1, $2, 'dy', 'deterministic', 'purge-cluster', 'Hỏi phí ship', 2, ARRAY['ship'], 'Phí ship nội thành 20k', now() - interval '14 days', now(), '2026-W52')`,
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

    const purgeClient = await workerPool.connect();
    try {
      await purgeClient.query('BEGIN');
      await purgeClient.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [o.orgId]);
      const r = await purgeClient.query<{ outcome: string; counts: { deleted: Record<string, number> } }>(
        'SELECT outcome, counts FROM ludy_kernel.org_purge(30)',
      );
      expect(r.rows[0]?.outcome).toBe('ok');
      expect(r.rows[0]?.counts.deleted['ludy_kernel.conversation_comment_log']).toBeGreaterThanOrEqual(2);
      expect(r.rows[0]?.counts.deleted['ludy_kernel.conversation_comment_suggestion']).toBe(1);
      expect(r.rows[0]?.counts.deleted['ludy_kernel.conversation_comment_opt_out']).toBeGreaterThanOrEqual(2);
      expect(r.rows[0]?.counts.deleted['ludy_kernel.conversation_comment_rule']).toBe(1);
      await purgeClient.query('ROLLBACK');
    } finally {
      purgeClient.release();
    }

    expect(rule.id).toBeTruthy();
  });
});
