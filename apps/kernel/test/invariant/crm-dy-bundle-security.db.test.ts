// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for event-driven Dy pre-staged action bundles (#9313):
//   1. Direct SQL RLS (dy_action_bundle_read) hides deal_inbound bundles for conversations the caller cannot read
//      and permits unlinked conversation_id IS NULL rows ONLY as dismissed/non-pending [đã xóa] tombstones;
//   2. Offboarding snapshot export (kernel.org.export.snapshot) enforces meeting_export_rows() isolation and
//      strips internal provenance/idempotency columns;
//   3. crm.dy_bundle.approve never leaks restricted deal_inbound or attendees-only meeting text into org-wide kernel.task;
//   4. Meeting deletion (including by member recorder via meeting_discard_transcribe) and text retention shred
//      scrub meeting_published dy_action_bundle items AND source-derived task titles via meeting_copies_clear(),
//      reject direct member forgery, and reject stale expectedSourceVersion staging after concurrent redaction;
//   5. Provider message removal (event.removed) and TikTok Shop 90-day partial message purge scrub all deal_inbound
//      bundles in the affected conversation (even when anchored on another messageId) and block stale contextMessageIds staging;
//   6. Gate & staging paths fail closed on spam-marked threads (intent = 'spam') and unverified direct senders.
// Part of the invariant suite: imports only package/app code under test and test/invariant/fixtures.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { buildFallbackDyBundle, type AiMeter } from '@ludy/agent';
import { computeMcpSourceSnapshotToken, createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  DY_BUNDLE_ERASED_SOURCE_ID,
  dyBundleConversationAdvisoryKey,
  type Deal,
  type DyBundleApproveOutput,
  type DyBundleListOutput,
  type DyBundleMeetingSource,
  type PipelineStage,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { runDyBundleEval, runDyBundleGenerate } from '../../src/dy-bundle-worker.ts';
import { enterUser } from './fixtures/context-token.ts';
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
const SENTINEL_ITEMS_OBJ = {
  dealNote: { summary: '[đã xóa]', nextStep: null, dueOn: null },
  replyDraft: null,
  proposedTask: null,
};
const SENTINEL_ITEMS = JSON.stringify(SENTINEL_ITEMS_OBJ);

suite('CRM Dy action bundle security invariants (#9313)', () => {
  const dbName = `ludy_test_dy_bundle_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let appDb: Db;
  let workerDb: Db;
  let rt: Runtime;
  let worker: Runtime;

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
    sessionId: randomUUID(),
  });

  async function waitForLockQuery(pattern: string, minCount = 1): Promise<void> {
    await withAdmin(async (admin) => {
      for (let i = 0; i < 150; i += 1) {
        const waiting = await admin.query<{ n: string }>(
          `SELECT count(*)::text AS n
           FROM pg_catalog.pg_stat_activity
           WHERE datname = pg_catalog.current_database()
             AND wait_event_type = 'Lock'
             AND state = 'active'
             AND query LIKE $1`,
          [pattern],
        );
        if (Number(waiting.rows[0]?.n ?? 0) >= minCount) return;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`Expected >= ${minCount} concurrent query matching ${pattern} to wait on lock`);
    });
  }

  async function withAdmin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = createDbClient({ connectionString: adminUrl }, dbIds);
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function inAdminTx<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    return withAdmin(async (client) => {
      await client.query('BEGIN');
      try {
        const res = await fn(client);
        await client.query('COMMIT');
        return res;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    });
  }

  const rows = <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) =>
    withAdmin(async (c) => (await c.query<T>(text, params)).rows);

  const convSnapToken = async (orgId: string, actor: UserActor, conversationId: string): Promise<string> => {
    const res = await rt.query<{ sourceSnapshotToken: string }>(
      'kernel.mcp.conversation_context',
      { conversationId },
      { actor, orgId },
    );
    return res.sourceSnapshotToken;
  };
  const meetingSnapToken = async (orgId: string, actor: UserActor, dealId: string, meetingId: string): Promise<string> => {
    const res = await rt.query<{ publishedMeetings: Array<{ id: string; sourceSnapshotToken: string }> }>(
      'crm.mcp.deal_context',
      { dealId, meetingId },
      { actor, orgId },
    );
    return res.publishedMeetings.find((m) => m.id === meetingId)?.sourceSnapshotToken ?? `dy_snap_v1:${'0'.repeat(64)}`;
  };

  async function inUserSql<T>(userId: string, orgId: string, fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = createDbClient({ connectionString: appUrl }, dbIds);
    await client.connect();
    try {
      await client.query('BEGIN');
      await enterUser(client, userId, orgId);
      try {
        const res = await fn(client);
        await client.query('COMMIT');
        return res;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    } finally {
      await client.end();
    }
  }

  const identity = (tag: string) =>
    upsertIdentity(appDb, {
      issuer: 'test-inv',
      subject: randomUUID(),
      email: `${tag}-${randomUUID().slice(0, 8)}@dybundle-inv.test`,
      name: null,
    }) as Promise<string>;

  async function setupOrg() {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org Dy Inv ${randomUUID().slice(0, 6)}`);
    const adminUser = await identity('admin');
    const member = await identity('member');
    await rows(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member')`,
      [orgId, adminUser, member],
    );
    const exec = <T>(userId: string, command: string, input: unknown) =>
      rt.execute<T>(command, input, { actor: asUser(userId), orgId });
    const query = <T>(userId: string, name: string, input: unknown) =>
      rt.query<T>(name, input, { actor: asUser(userId), orgId });

    await exec<PipelineStage[]>(owner, 'crm.pipeline.setup', {});
    const emailConn = randomUUID();
    const directConn = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
       VALUES ($1, $2, 'email', $3, 'Email Channel', $4),
              ($1, $5, 'facebook_page', $6, 'Direct Page', $4)`,
      [orgId, emailConn, `email-${orgId.slice(0, 8)}@company.test`, owner, directConn, `fb-${orgId.slice(0, 8)}`],
    );

    const party = async (name: string, email: string) =>
      rows<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, email) VALUES ($1, $2, 'person', $3) RETURNING id`,
        [orgId, name, email],
      ).then((r) => r[0]!.id);

    const deal = async (partyId: string, title: string, sourceConvId: string | null = null) => {
      const created = await exec<Deal>(owner, 'crm.deal.create', {
        partyId,
        title,
        amount: '15000000',
        expectedClose: null,
      });
      if (sourceConvId) {
        await rows(`UPDATE ludy_crm.deal SET source_conversation_id = $3 WHERE org_id = $1 AND id = $2`, [
          orgId,
          created.id,
          sourceConvId,
        ]);
      }
      return created;
    };

    const grantId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, coworker)
       VALUES ($1, $2, $3, $4, 'External Dy', 'ext.example.test', ARRAY['ludy.read', 'ludy.engage.write']::text[], $5, now(), now() + interval '30 days', $3, 'company', 'sales')`,
      [orgId, grantId, owner, `client-${grantId}`, `oauth-${grantId}`],
    );
    const engageActor: UserActor = {
      type: 'user',
      userId: owner,
      aal: 'aal1',
      mcp: {
        grantId,
        clientId: `client-${grantId}`,
        clientName: 'External Dy',
        scopes: ['ludy.read', 'ludy.engage.write'],
        kind: 'company',
      },
    };

    return { orgId, owner, admin: adminUser, member, emailConn, directConn, engageActor, exec, query, party, deal };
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

    const login = (role: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = dbIds ? dbIds.roleName(role) : role;
      u.password = password;
      return u.toString();
    };
    appUrl = login('ludy_app', 'test-app-pw');
    const appPool = createDbPool({ connectionString: appUrl, max: 4 }, dbIds);
    const workerPool = createDbPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 }, dbIds);
    pools.push(appPool, workerPool);
    appDb = createDb(appPool);
    workerDb = createDb(workerPool);

    rt = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...meetingsQueries],
    });
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS, mcpEntry: 'worker' }).register({
      commands: [...kernelCommands, ...crmCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...meetingsQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces dy_action_bundle_read RLS, meeting_export_rows() snapshot ACL, and restricted task text withholding', async () => {
    const o = await setupOrg();
    const other = await setupOrg();
    const partyId = await o.party('Chị Mai RLS', 'mai-rls@khach.test');
    const identId = randomUUID();
    const convVisible = randomUUID();
    const convHidden = randomUUID();

    await rows(
      `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, granted_by)
       VALUES ($1, $2, 'desk.agent', $3)`,
      [o.orgId, o.member, o.owner],
    );
    await rows(
      `INSERT INTO ludy_kernel.channel_access (org_id, channel_connection_id, user_id, created_by)
       VALUES ($1, $2, $3, $4)`,
      [o.orgId, o.emailConn, o.member, o.owner],
    );
    await rows(
      `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name, party_id)
       VALUES ($1, $2, 'email', 'mai-rls@khach.test', 'Chị Mai RLS', $3)`,
      [o.orgId, identId, partyId],
    );
    await rows(
      `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, sender_unverified, status, last_seq, last_message_at, last_inbound_at)
       VALUES ($1, $2, $3, 'email', 'th-inv-vis', $4, $5, false, 'pending', 1, now(), now()),
              ($1, $6, $7, 'direct', 'th-inv-hid', $4, $5, false, 'pending', 1, now(), now())`,
      [o.orgId, convVisible, o.emailConn, identId, partyId, convHidden, o.directConn],
    );
    const deal = await o.deal(partyId, 'Deal Invariant ACL', convVisible);

    const visibleBundle = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: deal.id,
        conversationId: convVisible,
        sourceKind: 'deal_inbound',
        sourceId: randomUUID(),
        sourceSnapshotToken: await convSnapToken(o.orgId, o.engageActor, convVisible),
        idempotencyKey: 'inv-vis-bundle',
        agent_run_ref: 'run-inv-1',
        wake_event_id: 'wake-inv-1',
        dealNote: { summary: 'SECRET_CONV_VISIBLE_9313', nextStep: 'SECRET_NEXT_9313', dueOn: null },
        proposedTask: { title: 'SECRET_TASK_9313', description: 'SECRET_TASK_DESC_9313', dueOn: null },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );
    const hiddenBundle = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: deal.id,
        conversationId: convHidden,
        sourceKind: 'deal_inbound',
        sourceId: randomUUID(),
        sourceSnapshotToken: await convSnapToken(o.orgId, o.engageActor, convHidden),
        idempotencyKey: 'inv-hid-bundle',
        proposedTask: { title: 'SECRET_HIDDEN_DIRECT_9313', description: 'SECRET_HIDDEN_DESC_9313', dueOn: null },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );

    const orgMeetingId = randomUUID();
    const privMeetingId = randomUUID();
    await rows(
      `INSERT INTO ludy_meetings.meeting (
         org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id,
         visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at,
         consent_notice_version, audio_retention_date, text_retention_date
       ) VALUES ($1, $2, 'Org Meeting Inv', 'vi', now() - interval '3 hours', now() - interval '2 hours', 900, $3,
                 'org', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365),
                ($1, $4, 'Private Meeting Inv', 'vi', now() - interval '2 hours', now() - interval '1 hour', 900, $3,
                 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365)`,
      [o.orgId, orgMeetingId, o.owner, privMeetingId],
    );
    await rows(
      `INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, deal_id, created_by)
       VALUES ($1, $2, $3, $4), ($1, $5, $3, $4)`,
      [o.orgId, orgMeetingId, deal.id, o.owner, privMeetingId],
    );
    await o.exec(o.owner, 'meetings.summary.save', { meetingId: orgMeetingId, summary: 'Public org summary', decisions: [] });
    await o.exec(o.owner, 'meetings.result.publish', { meetingId: orgMeetingId, confirmed: true });
    await o.exec(o.owner, 'meetings.summary.save', { meetingId: privMeetingId, summary: 'Private attendees secret', decisions: [] });
    await o.exec(o.owner, 'meetings.result.publish', { meetingId: privMeetingId, confirmed: true });

    const orgMeetingBundle = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: deal.id,
        sourceKind: 'meeting_published',
        sourceId: orgMeetingId,
        sourceSnapshotToken: await meetingSnapToken(o.orgId, o.engageActor, deal.id, orgMeetingId),
        idempotencyKey: 'inv-org-meeting',
        dealNote: { summary: 'Ghi chú họp công ty công khai', nextStep: 'Gửi đề xuất', dueOn: null },
        proposedTask: { title: 'Chuẩn bị tài liệu họp công khai', description: 'Nội dung công khai', dueOn: null },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );
    const privMeetingBundleId = randomUUID();
    await rows(
      `INSERT INTO ludy_crm.dy_action_bundle (
         org_id, id, deal_id, party_id, conversation_id, source_kind, source_id, source_occurred_at,
         idempotency_key, origin, coworker, tainted, status, items, expires_at
       ) VALUES ($1, $2, $3, $4, NULL, 'meeting_published', $5, now(), 'inv-priv-meeting', 'builtin', 'sales', true, 'pending', $6::jsonb, now() + interval '7 days')`,
      [
        o.orgId,
        privMeetingBundleId,
        deal.id,
        partyId,
        privMeetingId,
        JSON.stringify({
          dealNote: { summary: 'SECRET_ATTENDEES_NOTE_9313', nextStep: 'SECRET_ATTENDEES_NEXT_9313', dueOn: null },
          replyDraft: null,
          proposedTask: { title: 'SECRET_ATTENDEES_TASK_9313', description: 'SECRET_ATTENDEES_DESC_9313', dueOn: null },
        }),
      ],
    );

    // 1. Direct PostgreSQL RLS under ludy_app hides convHidden bundle from member lacking direct channel_access and isolates across orgs.
    const memberSqlIds = await inUserSql(o.member, o.orgId, async (c) => {
      const r = await c.query<{ id: string }>(
        `SELECT id FROM ludy_crm.dy_action_bundle WHERE org_id = $1 AND source_kind = 'deal_inbound' ORDER BY id`,
        [o.orgId],
      );
      return r.rows.map((row) => row.id);
    });
    expect(memberSqlIds).toEqual([visibleBundle.id]);

    const crossOrgIds = await inUserSql(other.owner, other.orgId, async (c) => {
      const r = await c.query<{ id: string }>(`SELECT id FROM ludy_crm.dy_action_bundle ORDER BY id`);
      return r.rows.map((row) => row.id);
    });
    expect(crossOrgIds).toEqual([]);

    // 2. Unlinked pending deal_inbound rows forged with replica trigger off remain unreadable under dy_action_bundle_read,
    //    whereas dismissed sentinel tombstones stay readable.
    const pendingUnlinkedId = randomUUID();
    await withAdmin(async (c) => {
      await c.query('BEGIN');
      await c.query("SET LOCAL session_replication_role = 'replica'");
      await c.query(
        `INSERT INTO ludy_crm.dy_action_bundle (
           org_id, id, deal_id, party_id, conversation_id, source_kind, source_id, source_occurred_at,
           origin, coworker, tainted, status, items, expires_at
         ) VALUES ($1, $2, $3, $4, NULL, 'deal_inbound', $5, now(), 'builtin', 'sales', true, 'pending', $6::jsonb, now() + interval '7 days')`,
        [o.orgId, pendingUnlinkedId, deal.id, partyId, randomUUID(), SENTINEL_ITEMS],
      );
      await c.query('COMMIT');
    });
    const unlinkedCheck = await inUserSql(o.owner, o.orgId, async (c) => {
      const r = await c.query<{ id: string }>(
        `SELECT id FROM ludy_crm.dy_action_bundle WHERE org_id = $1 AND id = $2`,
        [o.orgId, pendingUnlinkedId],
      );
      return r.rows;
    });
    expect(unlinkedCheck).toEqual([]);
    await rows(`DELETE FROM ludy_crm.dy_action_bundle WHERE org_id = $1 AND id = $2`, [o.orgId, pendingUnlinkedId]);

    // 3. Offboarding export snapshot includes visible rows without internal refs and excludes attendees-only meeting bundles.
    const exportedRows: Array<Record<string, unknown>> = [];
    await worker.stream(
      'kernel.org.export.snapshot',
      { table: 'crm.dy_action_bundle' },
      { actor: { type: 'system', component: 'export.inv.test' }, orgId: o.orgId },
      async (batch) => {
        const b = batch as { table: string; lines: string[] };
        for (const line of b.lines) exportedRows.push(JSON.parse(line) as Record<string, unknown>);
      },
    );
    expect(exportedRows.map((r) => r.id).sort()).toEqual([visibleBundle.id, hiddenBundle.id, orgMeetingBundle.id].sort());
    for (const r of exportedRows) {
      expect(r.idempotency_key).toBeUndefined();
      expect(r.agent_run_ref).toBeUndefined();
      expect(r.wake_event_id).toBeUndefined();
      expect(r.ai_grant_id).toBeUndefined();
    }

    // 4. Restricted deal_inbound & attendees-only meeting bundles withhold source text when approved into org-wide tasks.
    const appInbound = await o.exec<DyBundleApproveOutput>(o.owner, 'crm.dy_bundle.approve', {
      bundleId: visibleBundle.id,
      applyItems: ['deal_note', 'proposed_task'],
    });
    const appPriv = await o.exec<DyBundleApproveOutput>(o.owner, 'crm.dy_bundle.approve', {
      bundleId: privMeetingBundleId,
      applyItems: ['deal_note', 'proposed_task'],
    });
    const appOrg = await o.exec<DyBundleApproveOutput>(o.owner, 'crm.dy_bundle.approve', {
      bundleId: orgMeetingBundle.id,
      applyItems: ['deal_note'],
    });
    for (const tid of [appInbound.dealNoteTaskId!, appInbound.proposedTaskId!, appPriv.dealNoteTaskId!, appPriv.proposedTaskId!]) {
      const { task: t } = await o.query<{ task: { title: string; description: string | null } }>(o.member, 'kernel.task.get', {
        id: tid,
      });
      expect(t.title).not.toContain('SECRET_');
      expect(t.description).toBeNull();
    }
    const { task: orgTask } = await o.query<{ task: { title: string; description: string | null } }>(o.member, 'kernel.task.get', {
      id: appOrg.dealNoteTaskId!,
    });
    expect(orgTask.title).toBe('Gửi đề xuất');
    expect(orgTask.description).toBe('Ghi chú họp công ty công khai');

    // 5. meeting_published bundles carrying a restricted conversation_id / replyDraft (MCP or builtin) enforce
    //    ludy_kernel.conversation RLS in list/approve/dismiss, while builtin no-reply bundles mask conversationId to null.
    const dealMeetingReplyAcl = await o.deal(partyId, 'Deal Meeting Builtin Reply ACL');
    const dealMeetingConvAcl = await o.deal(partyId, 'Deal Meeting Conv Mask');
    const orgMeetingReplyId = randomUUID();
    const orgMeetingMaskId = randomUUID();
    await rows(
      `INSERT INTO ludy_meetings.meeting (
         org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id,
         visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at,
         consent_notice_version, audio_retention_date, text_retention_date
       ) VALUES ($1, $2, 'Org Meeting Reply ACL', 'vi', now() - interval '3 hours', now() - interval '2 hours', 600, $3,
                 'org', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365),
                ($1, $4, 'Org Meeting Conv Mask', 'vi', now() - interval '2 hours', now() - interval '1 hour', 600, $3,
                 'org', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365)`,
      [o.orgId, orgMeetingReplyId, o.owner, orgMeetingMaskId],
    );
    await rows(
      `INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, deal_id, created_by)
       VALUES ($1, $2, $3, $4), ($1, $5, $6, $4)`,
      [o.orgId, orgMeetingReplyId, dealMeetingReplyAcl.id, o.owner, orgMeetingMaskId, dealMeetingConvAcl.id],
    );
    await o.exec(o.owner, 'meetings.summary.save', { meetingId: orgMeetingReplyId, summary: 'Public reply meeting', decisions: [] });
    await o.exec(o.owner, 'meetings.result.publish', { meetingId: orgMeetingReplyId, confirmed: true });
    await o.exec(o.owner, 'meetings.summary.save', { meetingId: orgMeetingMaskId, summary: 'Public mask meeting', decisions: [] });
    await o.exec(o.owner, 'meetings.result.publish', { meetingId: orgMeetingMaskId, confirmed: true });

    const mcpHiddenConvMeetingBundle = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: deal.id,
        conversationId: convHidden,
        sourceKind: 'meeting_published',
        sourceId: orgMeetingId,
        sourceSnapshotToken: await meetingSnapToken(o.orgId, o.engageActor, deal.id, orgMeetingId),
        idempotencyKey: 'inv-meeting-mcp-hidden-conv',
        dealNote: { summary: 'SECRET_MEETING_HIDDEN_NOTE_9313', nextStep: 'SECRET_MEETING_HIDDEN_STEP_9313', dueOn: null },
        replyDraft: {
          subject: 'Re: Họp chốt lịch',
          body: 'SECRET_MEETING_HIDDEN_REPLY_9313',
          conversationId: convHidden,
        },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );
    const builtinHiddenReplyMeetingBundle = await worker.execute<{ created: boolean; bundle: { id: string } }>(
      'crm.dy_bundle.stage',
      {
        dealId: dealMeetingReplyAcl.id,
        partyId,
        conversationId: convHidden,
        sourceKind: 'meeting_published',
        sourceId: orgMeetingReplyId,
        sourceOccurredAt: new Date().toISOString(),
        idempotencyKey: 'inv-meeting-builtin-hidden-reply',
        items: {
          dealNote: { summary: 'SECRET_BUILTIN_HIDDEN_NOTE_9313', nextStep: null, dueOn: null },
          replyDraft: {
            subject: 'Re: Theo dõi họp',
            body: 'SECRET_BUILTIN_HIDDEN_REPLY_9313',
            conversationId: convHidden,
          },
          proposedTask: { title: 'SECRET_BUILTIN_HIDDEN_TASK_9313', description: null, dueOn: null },
        },
      },
      { actor: { type: 'system', component: 'crm.dy_bundle.generate' }, orgId: o.orgId },
    );
    expect(builtinHiddenReplyMeetingBundle.created).toBe(true);
    const builtinHiddenConvNoReplyBundle = await worker.execute<{ created: boolean; bundle: { id: string } }>(
      'crm.dy_bundle.stage',
      {
        dealId: dealMeetingConvAcl.id,
        partyId,
        conversationId: convHidden,
        sourceKind: 'meeting_published',
        sourceId: orgMeetingMaskId,
        sourceOccurredAt: new Date().toISOString(),
        idempotencyKey: 'inv-meeting-builtin-no-reply-mask',
        items: {
          dealNote: { summary: 'Ghi chú họp chung không kèm reply', nextStep: 'Gửi hồ sơ chung', dueOn: null },
          replyDraft: null,
          proposedTask: null,
        },
      },
      { actor: { type: 'system', component: 'crm.dy_bundle.generate' }, orgId: o.orgId },
    );
    expect(builtinHiddenConvNoReplyBundle.created).toBe(true);

    const memberMeetingDealList = await o.query<DyBundleListOutput>(o.member, 'crm.dy_bundle.list', { dealId: deal.id });
    const memberReplyDealList = await o.query<DyBundleListOutput>(o.member, 'crm.dy_bundle.list', {
      dealId: dealMeetingReplyAcl.id,
    });
    expect(memberMeetingDealList.bundles.some((b) => b.id === mcpHiddenConvMeetingBundle.id)).toBe(false);
    expect(memberReplyDealList.bundles).toEqual([]);
    expect(JSON.stringify(memberMeetingDealList)).not.toContain('SECRET_MEETING_HIDDEN_');
    expect(JSON.stringify(memberMeetingDealList)).not.toContain('SECRET_BUILTIN_HIDDEN_');

    const memberMaskList = await o.query<DyBundleListOutput>(o.member, 'crm.dy_bundle.list', {
      dealId: dealMeetingConvAcl.id,
    });
    expect(memberMaskList.bundles.map((b) => ({ id: b.id, conversationId: b.conversationId }))).toEqual([
      { id: builtinHiddenConvNoReplyBundle.bundle.id, conversationId: null },
    ]);

    for (const restrictedId of [mcpHiddenConvMeetingBundle.id, builtinHiddenReplyMeetingBundle.bundle.id]) {
      await expect(
        o.exec(o.member, 'crm.dy_bundle.approve', { bundleId: restrictedId, applyItems: ['deal_note'] }),
      ).rejects.toMatchObject({ status: 404, code: 'CONVERSATION_NOT_FOUND' });
      await expect(o.exec(o.member, 'crm.dy_bundle.dismiss', { bundleId: restrictedId })).rejects.toMatchObject({
        status: 404,
        code: 'CONVERSATION_NOT_FOUND',
      });
    }

    const memberMaskedApprove = await o.exec<DyBundleApproveOutput>(o.member, 'crm.dy_bundle.approve', {
      bundleId: builtinHiddenConvNoReplyBundle.bundle.id,
      applyItems: ['deal_note'],
    });
    expect(memberMaskedApprove.bundle.conversationId).toBeNull();
    expect(memberMaskedApprove.bundle.status).toBe('applied');

    const ownerMeetingDealList = await o.query<DyBundleListOutput>(o.owner, 'crm.dy_bundle.list', { dealId: deal.id });
    const ownerReplyDealList = await o.query<DyBundleListOutput>(o.owner, 'crm.dy_bundle.list', {
      dealId: dealMeetingReplyAcl.id,
    });
    expect(ownerMeetingDealList.bundles.some((b) => b.id === mcpHiddenConvMeetingBundle.id)).toBe(true);
    expect(ownerReplyDealList.bundles.some((b) => b.id === builtinHiddenReplyMeetingBundle.bundle.id)).toBe(true);
    const ownerApprovedMcpHidden = await o.exec<DyBundleApproveOutput>(o.owner, 'crm.dy_bundle.approve', {
      bundleId: mcpHiddenConvMeetingBundle.id,
      applyItems: ['reply_draft'],
    });
    expect(ownerApprovedMcpHidden.replyDraft?.conversationId).toBe(convHidden);
    const ownerDismissedBuiltinHidden = await o.exec<{ bundle: { status: string; conversationId: string | null } }>(
      o.owner,
      'crm.dy_bundle.dismiss',
      { bundleId: builtinHiddenReplyMeetingBundle.bundle.id },
    );
    expect(ownerDismissedBuiltinHidden.bundle.status).toBe('dismissed');
    expect(ownerDismissedBuiltinHidden.bundle.conversationId).toBe(convHidden);
  });

  it('scrubs meeting_published bundles via meeting_copies_clear() on member delete and retention shred while blocking direct member forgery', async () => {
    const o = await setupOrg();
    const partyId = await o.party('Chị Hoa Meeting Scrub', 'hoa-meet@khach.test');
    const deal = await o.deal(partyId, 'Deal Meeting Scrub');

    const mDel = randomUUID();
    const mShred = randomUUID();
    await rows(
      `INSERT INTO ludy_meetings.meeting (
         org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id,
         visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at,
         consent_notice_version, audio_retention_date, text_retention_date
       ) VALUES ($1, $2, 'Member Recorder Meeting', 'vi', now() - interval '3 hours', now() - interval '2 hours', 600, $3,
                 'org', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365),
                ($1, $4, 'Text Shred Meeting', 'vi', now() - interval '2 hours', now() - interval '1 hour', 600, $5,
                 'org', 'ready', 'told_at_start', $5, now(), '1.0', current_date + 20, current_date + 365)`,
      [o.orgId, mDel, o.member, mShred, o.owner],
    );
    await rows(
      `INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, deal_id, created_by)
       VALUES ($1, $2, $3, $4), ($1, $5, $3, $6)`,
      [o.orgId, mDel, deal.id, o.member, mShred, o.owner],
    );
    await o.exec(o.member, 'meetings.summary.save', { meetingId: mDel, summary: 'SECRET_MDEL_CANARY_9313', decisions: [] });
    await o.exec(o.member, 'meetings.result.publish', { meetingId: mDel, confirmed: true });
    await o.exec(o.owner, 'meetings.summary.save', { meetingId: mShred, summary: 'SECRET_MSHRED_CANARY_9313', decisions: [] });
    await o.exec(o.owner, 'meetings.result.publish', { meetingId: mShred, confirmed: true });

    const mDelSnapToken = await meetingSnapToken(o.orgId, o.engageActor, deal.id, mDel);
    const delPending = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: deal.id,
        sourceKind: 'meeting_published',
        sourceId: mDel,
        sourceSnapshotToken: mDelSnapToken,
        idempotencyKey: 'inv-mdel-pending',
        dealNote: { summary: 'SECRET_MDEL_PENDING hoa-meet@khach.test', nextStep: 'Bước bí mật', dueOn: null },
        proposedTask: { title: 'Task từ cuộc họp sẽ xóa', description: 'Chi tiết SECRET_MDEL', dueOn: null },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );
    const delApplied = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: deal.id,
        sourceKind: 'meeting_published',
        sourceId: mDel,
        sourceSnapshotToken: mDelSnapToken,
        idempotencyKey: 'inv-mdel-applied',
        dealNote: { summary: 'SECRET_MDEL_APPLIED hoa-meet@khach.test', nextStep: 'Bước đã duyệt từ họp', dueOn: null },
        proposedTask: { title: 'Task họp không mô tả sẽ xóa', description: null, dueOn: null },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );
    const appDel = await o.exec<DyBundleApproveOutput>(o.owner, 'crm.dy_bundle.approve', {
      bundleId: delApplied.id,
      applyItems: ['deal_note', 'proposed_task'],
    });
    const delEditedBundle = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: deal.id,
        sourceKind: 'meeting_published',
        sourceId: mDel,
        sourceSnapshotToken: mDelSnapToken,
        idempotencyKey: 'inv-mdel-edited-task',
        proposedTask: { title: 'Tiêu đề gốc trước khi sửa tay', description: null, dueOn: null },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );
    const appDelEdited = await o.exec<DyBundleApproveOutput>(o.owner, 'crm.dy_bundle.approve', {
      bundleId: delEditedBundle.id,
      applyItems: ['proposed_task'],
    });
    await o.exec(o.owner, 'kernel.task.update', {
      id: appDelEdited.proposedTaskId!,
      title: 'Tiêu đề do người dùng sửa tay',
    });

    const shredPending = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: deal.id,
        sourceKind: 'meeting_published',
        sourceId: mShred,
        sourceSnapshotToken: await meetingSnapToken(o.orgId, o.engageActor, deal.id, mShred),
        idempotencyKey: 'inv-mshred-pending',
        dealNote: { summary: 'SECRET_MSHRED_PENDING 0912345678', nextStep: null, dueOn: null },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );

    // Direct member SQL spoofing of sentinel erasure outside meeting_copies_clear() MUST be refused by dy_action_bundle_guard().
    await expect(
      inUserSql(o.member, o.orgId, async (c) => {
        await c.query(
          `UPDATE ludy_crm.dy_action_bundle
              SET items = $3::jsonb, status = 'dismissed', decided_at = now(), updated_at = now()
            WHERE org_id = $1 AND id = $2`,
          [o.orgId, delPending.id, SENTINEL_ITEMS],
        );
      }),
    ).rejects.toThrow(/DY_BUNDLE_FORBIDDEN/);

    // Member recorder deleting mDel triggers meeting_discard_transcribe -> meeting_copies_clear(OLD.id) and scrubs both pending & applied rows.
    await o.exec(o.member, 'meetings.meeting.delete', { meetingId: mDel });
    const afterDelRows = await rows<{ id: string; status: string; items: unknown }>(
      `SELECT id, status, items FROM ludy_crm.dy_action_bundle WHERE org_id = $1 AND id = ANY($2::uuid[]) ORDER BY id`,
      [o.orgId, [delPending.id, delApplied.id]],
    );
    const delPendingAfter = afterDelRows.find((r) => r.id === delPending.id)!;
    const delAppliedAfter = afterDelRows.find((r) => r.id === delApplied.id)!;
    expect(delPendingAfter.status).toBe('dismissed');
    expect(delPendingAfter.items).toEqual(SENTINEL_ITEMS_OBJ);
    expect(delAppliedAfter.status).toBe('applied');
    expect(delAppliedAfter.items).toEqual(SENTINEL_ITEMS_OBJ);

    // Meeting-derived task titles (including proposed_task with description: null) are scrubbed to '[đã xóa]', while human-edited titles survive.
    const delTaskRows = await rows<{ id: string; title: string; description: string | null; source_ref: Record<string, unknown> }>(
      `SELECT id, title, description, source_ref FROM ludy_kernel.task WHERE org_id = $1 AND id = ANY($2::uuid[])`,
      [o.orgId, [appDel.dealNoteTaskId!, appDel.proposedTaskId!, appDelEdited.proposedTaskId!]],
    );
    const scrubbedNoteTask = delTaskRows.find((t) => t.id === appDel.dealNoteTaskId)!;
    const scrubbedNullDescTask = delTaskRows.find((t) => t.id === appDel.proposedTaskId)!;
    const preservedEditedTask = delTaskRows.find((t) => t.id === appDelEdited.proposedTaskId)!;
    expect(scrubbedNoteTask.title).toBe('[đã xóa]');
    expect(scrubbedNoteTask.description).toBeNull();
    expect(scrubbedNoteTask.source_ref).not.toHaveProperty('titleFromSource');
    expect(scrubbedNullDescTask.title).toBe('[đã xóa]');
    expect(scrubbedNullDescTask.description).toBeNull();
    expect(preservedEditedTask.title).toBe('Tiêu đề do người dùng sửa tay');

    // System text retention shred invokes clearCopies -> meeting_copies_clear() and scrubs mShred's bundle.
    await rows(`UPDATE ludy_meetings.meeting SET text_retention_date = current_date - 1 WHERE org_id = $1 AND id = $2`, [
      o.orgId,
      mShred,
    ]);
    const shredRes = await worker.execute<{ applied: boolean }>(
      'meetings.retention.shred',
      { meetingId: mShred, kind: 'text' },
      { actor: { type: 'system', component: 'inv-retention' }, orgId: o.orgId },
    );
    expect(shredRes.applied).toBe(true);
    const shredAfter = (
      await rows<{ status: string; items: unknown }>(
        `SELECT status, items FROM ludy_crm.dy_action_bundle WHERE org_id = $1 AND id = $2`,
        [o.orgId, shredPending.id],
      )
    )[0]!;
    expect(shredAfter.status).toBe('dismissed');
    expect(shredAfter.items).toEqual(SENTINEL_ITEMS_OBJ);
    expect((await o.query<DyBundleListOutput>(o.owner, 'crm.dy_bundle.list', { dealId: deal.id })).bundles).toEqual([]);

    // Concurrent meeting redaction during AI generation blocks stale staging (CONTENT_CHANGED / skip_source_changed)
    // and scrubs approved task titles whose description was null.
    const dealRedact = await o.deal(partyId, 'Deal Redact Race');
    const mRedact = randomUUID();
    await rows(
      `INSERT INTO ludy_meetings.meeting (
         org_id, id, title, place, language, started_at, ended_at, length_seconds, recorder_user_id,
         visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at,
         consent_notice_version, audio_retention_date, text_retention_date
       ) VALUES ($1, $2, 'Cuộc họp sắp che PII', 'Văn phòng 0987 654 321', 'vi', now() - interval '2 hours', now() - interval '1 hour', 600, $3,
                 'org', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365)`,
      [o.orgId, mRedact, o.owner],
    );
    await rows(
      `INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, deal_id, created_by) VALUES ($1, $2, $3, $4)`,
      [o.orgId, mRedact, dealRedact.id, o.owner],
    );
    await o.exec(o.owner, 'meetings.summary.save', { meetingId: mRedact, summary: 'Gọi 0987 654 321 để chốt lại.', decisions: ['Giữ giá cũ'] });
    await o.exec(o.owner, 'meetings.result.publish', { meetingId: mRedact, confirmed: true });

    const preRedactSource = await worker.query<DyBundleMeetingSource | null>(
      'meetings.dy_bundle.source',
      { meetingId: mRedact },
      { actor: { type: 'system', component: 'inv-redact-race' }, orgId: o.orgId },
    );
    expect(preRedactSource?.sourceVersion).toBeTruthy();

    const preRedactToken = await meetingSnapToken(o.orgId, o.engageActor, dealRedact.id, mRedact);
    const approvedRedactBundle = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: dealRedact.id,
        sourceKind: 'meeting_published',
        sourceId: mRedact,
        sourceSnapshotToken: preRedactToken,
        idempotencyKey: 'inv-redact-approved-task',
        proposedTask: { title: 'Gọi 0987 654 321 chốt đơn', description: null, dueOn: null },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );
    const appRedact = await o.exec<DyBundleApproveOutput>(o.owner, 'crm.dy_bundle.approve', {
      bundleId: approvedRedactBundle.id,
      applyItems: ['proposed_task'],
    });

    const scanRedact = await o.query<{
      candidates: Array<{
        surface: string;
        targetId: string;
        decisionIndex: number | null;
        kind: string;
        startPos: number;
        version: string;
      }>;
    }>(o.owner, 'meetings.transcript.redact_candidates', { meetingId: mRedact });
    expect(scanRedact.candidates.length).toBeGreaterThanOrEqual(1);

    await o.exec(o.owner, 'meetings.transcript.redact', {
      meetingId: mRedact,
      confirmed: true,
      items: scanRedact.candidates.map((c) => ({
        surface: c.surface,
        targetId: c.targetId,
        decisionIndex: c.decisionIndex,
        kind: c.kind,
        startPos: c.startPos,
        version: c.version,
      })),
    });

    await expect(
      rt.execute(
        'crm.mcp.dy_bundle_stage',
        {
          dealId: dealRedact.id,
          sourceKind: 'meeting_published',
          sourceId: mRedact,
          sourceSnapshotToken: preRedactToken,
          idempotencyKey: 'inv-redact-stale-mcp-token',
          dealNote: { summary: '0987 654 321 text after redact', nextStep: null, dueOn: null },
        },
        { actor: o.engageActor, orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'CONTENT_CHANGED' });

    const dealGenRace = await o.deal(partyId, 'Deal Gen Race Clean');
    const mRedactRace = randomUUID();
    await rows(
      `INSERT INTO ludy_meetings.meeting (
         org_id, id, title, place, language, started_at, ended_at, length_seconds, recorder_user_id,
         visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at,
         consent_notice_version, audio_retention_date, text_retention_date
       ) VALUES ($1, $2, 'Cuộc họp đua AI và che PII', 'Chi nhánh 0987 654 321', 'vi', now() - interval '2 hours', now() - interval '1 hour', 600, $3,
                 'org', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365)`,
      [o.orgId, mRedactRace, o.owner],
    );
    await rows(
      `INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, deal_id, created_by) VALUES ($1, $2, $3, $4)`,
      [o.orgId, mRedactRace, dealGenRace.id, o.owner],
    );
    await o.exec(o.owner, 'meetings.summary.save', { meetingId: mRedactRace, summary: 'Gọi 0987 654 321 xác nhận lại.', decisions: ['Chờ xác nhận'] });
    await o.exec(o.owner, 'meetings.result.publish', { meetingId: mRedactRace, confirmed: true });

    const preRaceSource = await worker.query<DyBundleMeetingSource | null>(
      'meetings.dy_bundle.source',
      { meetingId: mRedactRace },
      { actor: { type: 'system', component: 'inv-redact-race-2' }, orgId: o.orgId },
    );
    expect(preRaceSource?.sourceVersion).toBeTruthy();

    const scanRace = await o.query<{
      candidates: Array<{
        surface: string;
        targetId: string;
        decisionIndex: number | null;
        kind: string;
        startPos: number;
        version: string;
      }>;
    }>(o.owner, 'meetings.transcript.redact_candidates', { meetingId: mRedactRace });
    expect(scanRace.candidates.length).toBeGreaterThanOrEqual(1);

    const noopMeter: AiMeter = { admit: async () => undefined, record: async () => undefined };
    const genRaceResult = await runDyBundleGenerate(
      {
        runtime: worker,
        meter: noopMeter,
        dyBundleWriter: {
          generate: async (facts) => {
            await o.exec(o.owner, 'meetings.transcript.redact', {
              meetingId: mRedactRace,
              confirmed: true,
              items: scanRace.candidates.map((c) => ({
                surface: c.surface,
                targetId: c.targetId,
                decisionIndex: c.decisionIndex,
                kind: c.kind,
                startPos: c.startPos,
                version: c.version,
              })),
            });
            return { kind: 'bundle', draft: buildFallbackDyBundle(facts) };
          },
        },
      },
      {
        orgId: o.orgId,
        bundleKey: `builtin:meeting_published:${mRedactRace}:${dealGenRace.id}`,
        sourceKind: 'meeting_published',
        sourceId: mRedactRace,
        dealId: dealGenRace.id,
        partyId,
        conversationId: null,
        sourceOccurredAt: new Date().toISOString(),
      },
    );
    expect(genRaceResult).toEqual({ outcome: 'skip_source_changed', created: false });
    expect(
      (
        await rows<{ id: string }>(
          `SELECT id FROM ludy_crm.dy_action_bundle WHERE org_id = $1 AND deal_id = $2`,
          [o.orgId, dealGenRace.id],
        )
      ).length,
    ).toBe(0);

    // Approved task created from the redacted meeting has its title scrubbed too (even when description is null),
    // and direct stage with pre-redaction expectedSourceVersion fails closed with CONTENT_CHANGED (409).
    const redactTaskAfter = (
      await rows<{ title: string }>(
        `SELECT title FROM ludy_kernel.task WHERE org_id = $1 AND id = $2`,
        [o.orgId, appRedact.proposedTaskId!],
      )
    )[0]!;
    expect(redactTaskAfter.title).toBe('[đã xóa]');
    await expect(
      worker.execute(
        'crm.dy_bundle.stage',
        {
          dealId: dealGenRace.id,
          partyId,
          conversationId: null,
          sourceKind: 'meeting_published',
          sourceId: mRedactRace,
          sourceOccurredAt: new Date().toISOString(),
          idempotencyKey: 'inv-stale-version-check',
          expectedSourceVersion: preRaceSource!.sourceVersion,
          items: { dealNote: { summary: 'Stale pre-redaction text', nextStep: null, dueOn: null }, replyDraft: null, proposedTask: null },
        },
        { actor: { type: 'system', component: 'crm.dy_bundle.generate' }, orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'CONTENT_CHANGED' });

    // BLOCK-2 regression: meetings.dy_bundle.visible_for_user tolerates lockShare: true inside read-only queries,
    // allows non-recorder org members to approve org-visible meetings without triggering UPDATE RLS rejection on FOR SHARE,
    // and serializes crm.dy_bundle.approve (pg_advisory_xact_lock_shared) BEFORE dy_action_bundle FOR UPDATE against
    // concurrent redaction/clearing without deadlocking or leaking an unredacted task.
    const mLockRace = randomUUID();
    await rows(
      `INSERT INTO ludy_meetings.meeting (
         org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id,
         visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at,
         consent_notice_version, audio_retention_date, text_retention_date
       ) VALUES ($1, $2, 'Cuộc họp kiểm tra khóa advisory shared', 'vi', now() - interval '2 hours', now() - interval '1 hour', 600, $3,
                 'org', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365)`,
      [o.orgId, mLockRace, o.owner],
    );
    await rows(
      `INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, deal_id, created_by) VALUES ($1, $2, $3, $4)`,
      [o.orgId, mLockRace, dealGenRace.id, o.owner],
    );
    await o.exec(o.owner, 'meetings.summary.save', { meetingId: mLockRace, summary: 'Xác nhận tiến độ hợp đồng race-9313.', decisions: [] });
    await o.exec(o.owner, 'meetings.result.publish', { meetingId: mLockRace, confirmed: true });

    const roVis = await o.query<{ visibleKeys: string[]; restrictedKeys: string[] }>(
      o.member,
      'meetings.dy_bundle.visible_for_user',
      { checks: [{ meetingId: mLockRace, dealId: dealGenRace.id }], lockShare: true },
    );
    expect(roVis.visibleKeys).toEqual([`${mLockRace}:${dealGenRace.id}`]);

    // Non-recorder o.member successfully approves an org-visible meeting_published bundle (proving lockShare does not trip UPDATE RLS).
    const mLockRaceToken = await meetingSnapToken(o.orgId, o.engageActor, dealGenRace.id, mLockRace);
    const memberApproveBundle = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: dealGenRace.id,
        sourceKind: 'meeting_published',
        sourceId: mLockRace,
        sourceSnapshotToken: mLockRaceToken,
        idempotencyKey: 'inv-non-recorder-org-approve',
        proposedTask: { title: 'Việc cho thành viên không ghi âm duyệt', description: 'Chi tiết công khai', dueOn: null },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );
    const memberApproved = await o.exec<DyBundleApproveOutput>(o.member, 'crm.dy_bundle.approve', {
      bundleId: memberApproveBundle.id,
      applyItems: ['proposed_task'],
    });
    expect(memberApproved.proposedTaskId).toBeTruthy();

    const racePending = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: dealGenRace.id,
        sourceKind: 'meeting_published',
        sourceId: mLockRace,
        sourceSnapshotToken: mLockRaceToken,
        idempotencyKey: 'inv-lock-share-approve-race',
        proposedTask: { title: 'Gửi xác nhận hợp đồng race-9313', description: null, dueOn: null },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );

    const dyBundleLockKey = `meetings.dy_bundle:${o.orgId.toLowerCase()}:${mLockRace.toLowerCase()}`;
    let approveOutcome: Promise<{ ok: true } | { ok: false; error: unknown }> | null = null;
    await inUserSql(o.owner, o.orgId, async (c) => {
      await c.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))', [dyBundleLockKey]);
      approveOutcome = o
        .exec<DyBundleApproveOutput>(o.member, 'crm.dy_bundle.approve', {
          bundleId: racePending.id,
          applyItems: ['proposed_task'],
        })
        .then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ ok: false as const, error }),
        );
      await waitForLockQuery('%pg_advisory_xact_lock_shared%');
      await c.query('SELECT ludy_meetings.meeting_copies_clear($1::uuid)', [mLockRace]);
    });
    const resolvedRace = await approveOutcome!;
    expect(resolvedRace.ok).toBe(false);
    if (!resolvedRace.ok) expect(resolvedRace.error).toMatchObject({ status: 409, code: 'BUNDLE_NOT_PENDING' });
    expect(
      (
        await rows<{ id: string }>(
          `SELECT id FROM ludy_kernel.task WHERE org_id = $1 AND id <> $2 AND pg_catalog.lower(source_ref ->> 'id') = $3`,
          [o.orgId, memberApproved.proposedTaskId!, mLockRace],
        )
      ).length,
    ).toBe(0);

    // BLOCK-1 regression: kernel.personal_data.erase locks dy_action_bundle AFTER ludy_kernel.task (matching
    // meeting_copies_clear: meeting -> project_triage_item -> task -> dy_action_bundle), avoiding 40P01 AB-BA deadlocks.
    const partyEraseLock = await o.party('Chị An Lock', 'an-lock@khach.test');
    const dealEraseLock = await o.deal(partyEraseLock, 'Deal Erase Lock Race');
    const otherEraseParty = await o.party('Anh Minh Lock', 'minh-lock@khach.test');
    const otherEraseDeal = await o.deal(otherEraseParty, 'Deal Other Pass 2');
    const mEraseLock = randomUUID();
    await rows(
      `INSERT INTO ludy_meetings.meeting (
         org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id,
         visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at,
         consent_notice_version, audio_retention_date, text_retention_date
       ) VALUES ($1, $2, 'Cuộc họp kiểm tra thứ tự khóa erase', 'vi', now() - interval '2 hours', now() - interval '1 hour', 600, $3,
                 'org', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365)`,
      [o.orgId, mEraseLock, o.owner],
    );
    await rows(`INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, deal_id, created_by) VALUES ($1, $2, $3, $4)`, [
      o.orgId,
      mEraseLock,
      dealEraseLock.id,
      o.owner,
    ]);
    const mOtherErase = randomUUID();
    await rows(
      `INSERT INTO ludy_meetings.meeting (
         org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id,
         visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at,
         consent_notice_version, audio_retention_date, text_retention_date
       ) VALUES ($1, $2, 'Cuộc họp phụ Pass 2', 'vi', now() - interval '2 hours', now() - interval '1 hour', 600, $3,
                 'org', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365)`,
      [o.orgId, mOtherErase, o.owner],
    );
    await rows(`INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, deal_id, created_by) VALUES ($1, $2, $3, $4)`, [
      o.orgId,
      mOtherErase,
      otherEraseDeal.id,
      o.owner,
    ]);
    await o.exec(o.owner, 'meetings.summary.save', { meetingId: mEraseLock, summary: 'Chốt lịch họp tuần tới', decisions: [] });
    await o.exec(o.owner, 'meetings.result.publish', { meetingId: mEraseLock, confirmed: true });
    await o.exec(o.owner, 'meetings.summary.save', { meetingId: mOtherErase, summary: 'Trao đổi nội bộ tiếp theo', decisions: [] });
    await o.exec(o.owner, 'meetings.result.publish', { meetingId: mOtherErase, confirmed: true });

    const mEraseLockToken = await meetingSnapToken(o.orgId, o.engageActor, dealEraseLock.id, mEraseLock);
    const eraseTaskBundle = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: dealEraseLock.id,
        sourceKind: 'meeting_published',
        sourceId: mEraseLock,
        sourceSnapshotToken: mEraseLockToken,
        idempotencyKey: 'inv-erase-lock-task-bundle',
        proposedTask: { title: 'Gọi an-lock@khach.test gửi báo giá', description: null, dueOn: null },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );
    const appEraseTask = await o.exec<DyBundleApproveOutput>(o.owner, 'crm.dy_bundle.approve', {
      bundleId: eraseTaskBundle.id,
      applyItems: ['proposed_task'],
    });
    const erasePendingBundle = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: dealEraseLock.id,
        sourceKind: 'meeting_published',
        sourceId: mEraseLock,
        sourceSnapshotToken: mEraseLockToken,
        idempotencyKey: 'inv-erase-lock-pending-bundle',
        dealNote: { summary: 'Pending cần giữ đồng bộ khóa', nextStep: null, dueOn: null },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );
    const pass2Bundle = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: otherEraseDeal.id,
        sourceKind: 'meeting_published',
        sourceId: mOtherErase,
        sourceSnapshotToken: await meetingSnapToken(o.orgId, o.engageActor, otherEraseDeal.id, mOtherErase),
        idempotencyKey: 'inv-erase-lock-pass2-bundle',
        dealNote: { summary: 'Trao đổi cùng an-lock@khach.test về tiến độ', nextStep: null, dueOn: null },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );

    let eraseRaceOutcome: Promise<
      { ok: true; value: { erased: Array<{ column: string; rows: number }> } } | { ok: false; error: unknown }
    > | null = null;
    await inUserSql(o.owner, o.orgId, async (c) => {
      await c.query('SELECT id FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [o.orgId, mEraseLock]);
      await c.query('SELECT id FROM ludy_kernel.task WHERE org_id = $1 AND id = $2 FOR UPDATE', [
        o.orgId,
        appEraseTask.proposedTaskId!,
      ]);
      eraseRaceOutcome = rt
        .execute<{ erased: Array<{ column: string; rows: number }> }>(
          'kernel.personal_data.erase',
          { value: 'an-lock@khach.test' },
          { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
        )
        .then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        );
      await waitForLockQuery('%UPDATE ludy_kernel.task%');
      await c.query('SELECT ludy_meetings.meeting_copies_clear($1::uuid)', [mEraseLock]);
    });
    const eraseRaceResult = await eraseRaceOutcome!;
    expect(eraseRaceResult.ok).toBe(true);
    if (!eraseRaceResult.ok) throw eraseRaceResult.error;
    expect(eraseRaceResult.value.erased.some((e) => e.column === 'ludy_crm.dy_action_bundle.items' && e.rows >= 1)).toBe(true);
    const eraseBundlesAfter = await rows<{
      id: string;
      status: string;
      items: unknown;
      source_id: string;
      source_version: string | null;
      context_message_ids: string[];
      idempotency_key: string | null;
    }>(
      `SELECT id, status, items, source_id, source_version, context_message_ids, idempotency_key
         FROM ludy_crm.dy_action_bundle WHERE org_id = $1 AND id = ANY($2::uuid[])`,
      [o.orgId, [erasePendingBundle.id, pass2Bundle.id]],
    );
    const pass1After = eraseBundlesAfter.find((r) => r.id === erasePendingBundle.id);
    const pass2After = eraseBundlesAfter.find((r) => r.id === pass2Bundle.id);
    expect(pass1After?.status).toBe('dismissed');
    expect(pass1After?.items).toEqual(SENTINEL_ITEMS_OBJ);
    // Pass 1 PDPL erasure scrubs residual source handles (source_id, source_version, context_message_ids, idempotency_key) (#9691).
    expect(pass1After?.source_id).toBe(DY_BUNDLE_ERASED_SOURCE_ID);
    expect(pass1After?.source_version).toBeNull();
    expect(pass1After?.context_message_ids).toEqual([]);
    expect(pass1After?.idempotency_key).toBeNull();
    expect(pass2After?.status).toBe('pending');
    expect(JSON.stringify(pass2After?.items)).toContain('[đã xóa]');
    // Pass 2 partial redaction keeps provenance handles immutable.
    expect(pass2After?.source_id).toBe(mOtherErase);
    expect(pass2After?.idempotency_key).toContain('inv-erase-lock-pass2-bundle');

    // Direct SQL mutation of source_id / source_version / context_message_ids / idempotency_key outside Pass 1 sentinel scrub
    // is rejected by dy_action_bundle_guard (#9691).
    await expect(
      inUserSql(o.owner, o.orgId, async (c) => {
        await c.query(`UPDATE ludy_crm.dy_action_bundle SET source_id = $3::uuid WHERE org_id = $1 AND id = $2`, [
          o.orgId,
          pass2Bundle.id,
          randomUUID(),
        ]);
      }),
    ).rejects.toThrow(/DY_BUNDLE_IMMUTABLE/);
    await expect(
      inUserSql(o.owner, o.orgId, async (c) => {
        await c.query(
          `UPDATE ludy_crm.dy_action_bundle SET source_id = $3::uuid, source_version = NULL, context_message_ids = '{}'::uuid[], idempotency_key = NULL WHERE org_id = $1 AND id = $2`,
          [o.orgId, pass2Bundle.id, DY_BUNDLE_ERASED_SOURCE_ID],
        );
      }),
    ).rejects.toThrow(/DY_BUNDLE_IMMUTABLE/);
    await expect(
      inUserSql(o.owner, o.orgId, async (c) => {
        await c.query(`UPDATE ludy_crm.dy_action_bundle SET idempotency_key = NULL WHERE org_id = $1 AND id = $2`, [
          o.orgId,
          pass2Bundle.id,
        ]);
      }),
    ).rejects.toThrow(/DY_BUNDLE_IMMUTABLE/);
  });

  it('scrubs deal_inbound bundles on provider removal and TikTok partial message purge, and blocks spam/unverified direct events', async () => {
    const o = await setupOrg();
    const partyId = await o.party('Anh Nam Scrub', 'nam-scrub@khach.test');
    const identEmail = randomUUID();
    const dealEmail = await o.deal(partyId, 'Deal Removed Msg');

    const extEmailMsgId = 'ext-msg-remove-1';
    const extDirectMsgId = 'ext-msg-direct-unv';
    await rows(
      `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name, party_id)
       VALUES ($1, $2, 'email', 'nam-scrub@khach.test', 'Anh Nam Scrub', $3)`,
      [o.orgId, identEmail, partyId],
    );
    await worker.execute(
      'kernel.conversation.ingest',
      {
        connectionId: o.emailConn,
        events: [
          {
            kind: 'email',
            threadId: 'th-remove-email',
            messageId: extEmailMsgId,
            direction: 'in',
            contact: { id: 'nam-scrub@khach.test', name: 'Anh Nam Scrub' },
            text: 'SECRET_REMOVED_BODY_9313 cần xóa ngay khi gỡ',
            at: new Date().toISOString(),
            verified: true,
          },
        ],
      },
      { actor: { type: 'system', component: 'inv-ingest' }, orgId: o.orgId },
    );
    const emailRow = (
      await rows<{ id: string; conversation_id: string }>(
        `SELECT id, conversation_id FROM ludy_kernel.conversation_message WHERE org_id = $1 AND external_message_id = $2`,
        [o.orgId, extEmailMsgId],
      )
    )[0]!;
    await rows(
      `UPDATE ludy_kernel.conversation SET id = id, party_id = $2, party_linked_by = 'person', sender_unverified = false WHERE org_id = $1 AND id = $3`,
      [o.orgId, partyId, emailRow.conversation_id],
    );

    const emailSnapV1 = await convSnapToken(o.orgId, o.engageActor, emailRow.conversation_id);
    const stagedPending = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: dealEmail.id,
        conversationId: emailRow.conversation_id,
        sourceKind: 'deal_inbound',
        sourceId: emailRow.id,
        sourceSnapshotToken: emailSnapV1,
        idempotencyKey: 'inv-msg-rem-pending',
        dealNote: { summary: 'SECRET_REMOVED_BODY_9313 tóm tắt', nextStep: 'Gọi lại', dueOn: null },
        replyDraft: { subject: 'Re', body: 'SECRET_REMOVED_BODY_9313 reply', conversationId: emailRow.conversation_id },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );
    const stagedApplied = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: dealEmail.id,
        conversationId: emailRow.conversation_id,
        sourceKind: 'deal_inbound',
        sourceId: emailRow.id,
        sourceSnapshotToken: emailSnapV1,
        idempotencyKey: 'inv-msg-rem-applied',
        dealNote: { summary: 'SECRET_REMOVED_BODY_9313 applied', nextStep: null, dueOn: null },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );
    await o.exec(o.owner, 'crm.dy_bundle.approve', { bundleId: stagedApplied.id, applyItems: ['deal_note'] });

    // Provider reports message removed -> ingest blanks message and scrubs pending + applied bundles without killing thread.
    await worker.execute(
      'kernel.conversation.ingest',
      {
        connectionId: o.emailConn,
        events: [
          {
            kind: 'email',
            threadId: 'th-remove-email',
            messageId: extEmailMsgId,
            direction: 'in',
            contact: { id: 'nam-scrub@khach.test' },
            text: '',
            at: new Date().toISOString(),
            removed: true,
          },
        ],
      },
      { actor: { type: 'system', component: 'inv-ingest-remove' }, orgId: o.orgId },
    );
    const afterRemove = await rows<{ id: string; status: string; items: unknown }>(
      `SELECT id, status, items FROM ludy_crm.dy_action_bundle WHERE org_id = $1 AND id = ANY($2::uuid[])`,
      [o.orgId, [stagedPending.id, stagedApplied.id]],
    );
    expect(afterRemove.find((r) => r.id === stagedPending.id)?.status).toBe('dismissed');
    expect(afterRemove.find((r) => r.id === stagedPending.id)?.items).toEqual(SENTINEL_ITEMS_OBJ);
    expect(afterRemove.find((r) => r.id === stagedApplied.id)?.status).toBe('applied');
    expect(afterRemove.find((r) => r.id === stagedApplied.id)?.items).toEqual(SENTINEL_ITEMS_OBJ);
    await expect(o.exec(o.owner, 'crm.dy_bundle.approve', { bundleId: stagedPending.id })).rejects.toMatchObject({
      code: 'BUNDLE_NOT_PENDING',
    });

    // Attempting to stage against a platform-removed message is also rejected (both builtin worker and MCP agent).
    await expect(
      worker.execute(
        'crm.dy_bundle.stage',
        {
          dealId: dealEmail.id,
          partyId,
          conversationId: emailRow.conversation_id,
          sourceKind: 'deal_inbound',
          sourceId: emailRow.id,
          sourceOccurredAt: new Date().toISOString(),
          idempotencyKey: 'inv-msg-rem-late-stage',
          items: { dealNote: { summary: 'Late text', nextStep: null, dueOn: null }, replyDraft: null, proposedTask: null },
        },
        { actor: { type: 'system', component: 'crm.dy_bundle.generate' }, orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });
    await expect(
      rt.execute(
        'crm.mcp.dy_bundle_stage',
        {
          dealId: dealEmail.id,
          conversationId: emailRow.conversation_id,
          sourceKind: 'deal_inbound',
          sourceId: emailRow.id,
          sourceSnapshotToken: emailSnapV1,
          idempotencyKey: 'inv-msg-rem-late-mcp',
          dealNote: { summary: 'Late MCP text', nextStep: null, dueOn: null },
        },
        { actor: o.engageActor, orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });
    await expect(
      rt.execute(
        'crm.mcp.dy_bundle_stage',
        {
          dealId: dealEmail.id,
          conversationId: emailRow.conversation_id,
          sourceKind: 'deal_inbound',
          sourceId: emailRow.conversation_id,
          sourceSnapshotToken: emailSnapV1,
          idempotencyKey: 'inv-msg-rem-late-mcp-conv',
          dealNote: { summary: 'Removed text staged with conv sourceId', nextStep: null, dueOn: null },
        },
        { actor: o.engageActor, orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'CONTENT_CHANGED' });

    // TikTok Shop partial 90-day message purge removes msgOld while leaving thread + msgFresh intact and scrubs msgOld's bundle.
    const ttConn = randomUUID();
    const ttIdent = randomUUID();
    const ttConv = randomUUID();
    const ttMsgOld = randomUUID();
    const ttMsgFresh = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
       VALUES ($1, $2, 'tiktok_shop', $3, 'TT Shop Inv', $4)`,
      [o.orgId, ttConn, `tt-${o.orgId.slice(0, 8)}`, o.owner],
    );
    await rows(
      `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name, party_id)
       VALUES ($1, $2, 'tiktok_shop', 'tt-buyer-9313', 'Buyer TT', $3)`,
      [o.orgId, ttIdent, partyId],
    );
    await rows(
      `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, party_linked_by, sender_unverified, status, last_seq, last_message_at, last_inbound_at)
       VALUES ($1, $2, $3, 'direct', 'th-tt-partial', $4, $5, 'person', false, 'pending', 2, now(), now())`,
      [o.orgId, ttConv, ttConn, ttIdent, partyId],
    );
    await rows(
      `INSERT INTO ludy_kernel.conversation_message (
         org_id, id, conversation_id, channel_connection_id, kind, seq, direction, external_message_id, sent_at, received_at, author_kind, body, sender_verified, tainted
       ) VALUES ($1, $2, $3, $4, 'direct', 1, 'in', 'tt-old-1', now() - interval '95 days', now() - interval '95 days', 'contact', 'SECRET_TIKTOK_OLD_9313', NULL, true),
                ($1, $5, $3, $4, 'direct', 2, 'in', 'tt-fresh-2', now() - interval '1 day', now() - interval '1 day', 'contact', 'Fresh TikTok message', NULL, true)`,
      [o.orgId, ttMsgOld, ttConv, ttConn, ttMsgFresh],
    );
    const ttBundle = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: dealEmail.id,
        conversationId: ttConv,
        sourceKind: 'deal_inbound',
        sourceId: ttMsgOld,
        sourceSnapshotToken: await convSnapToken(o.orgId, o.engageActor, ttConv),
        idempotencyKey: 'inv-tt-old-bundle',
        dealNote: { summary: 'SECRET_TIKTOK_OLD_9313 summary', nextStep: null, dueOn: null },
        replyDraft: { subject: null, body: 'SECRET_TIKTOK_OLD_9313 reply', conversationId: ttConv },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );
    // Builtin bundle anchored at ttMsgFresh whose 5-message context window included ttMsgOld MUST also be scrubbed when ttMsgOld purges.
    const ttFreshBundle = await worker.execute<{ created: boolean; bundle: { id: string } }>(
      'crm.dy_bundle.stage',
      {
        dealId: dealEmail.id,
        partyId,
        conversationId: ttConv,
        sourceKind: 'deal_inbound',
        sourceId: ttMsgFresh,
        sourceOccurredAt: new Date(Date.now() - 86_400_000).toISOString(),
        idempotencyKey: 'inv-tt-fresh-context-bundle',
        contextMessageIds: [ttMsgOld, ttMsgFresh],
        items: {
          dealNote: { summary: 'Derived from SECRET_TIKTOK_OLD_9313 + fresh', nextStep: null, dueOn: null },
          replyDraft: null,
          proposedTask: null,
        },
      },
      { actor: { type: 'system', component: 'crm.dy_bundle.generate' }, orgId: o.orgId },
    );
    expect(ttFreshBundle.created).toBe(true);
    expect(ttFreshBundle.bundle.id).not.toBe(ttBundle.id);

    await worker.execute(
      'kernel.conversation.purge_expired',
      { limit: 100 },
      { actor: { type: 'system', component: 'inv-conv-purge' }, orgId: o.orgId },
    );
    expect(
      (await rows<{ id: string }>(`SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2`, [o.orgId, ttConv])).length,
    ).toBe(1);
    expect(
      (await rows<{ id: string }>(`SELECT id FROM ludy_kernel.conversation_message WHERE org_id = $1 AND id = $2`, [o.orgId, ttMsgFresh])).length,
    ).toBe(1);
    expect(
      (await rows<{ id: string }>(`SELECT id FROM ludy_kernel.conversation_message WHERE org_id = $1 AND id = $2`, [o.orgId, ttMsgOld])).length,
    ).toBe(0);
    const ttBundlesAfter = await rows<{ id: string; status: string; items: unknown }>(
      `SELECT id, status, items FROM ludy_crm.dy_action_bundle WHERE org_id = $1 AND id = ANY($2::uuid[])`,
      [o.orgId, [ttBundle.id, ttFreshBundle.bundle.id]],
    );
    for (const row of ttBundlesAfter) {
      expect(row.status).toBe('dismissed');
      expect(row.items).toEqual(SENTINEL_ITEMS_OBJ);
    }

    // Late builtin staging anchored on surviving ttMsgFresh but referencing purged context ttMsgOld fails closed.
    await expect(
      worker.execute(
        'crm.dy_bundle.stage',
        {
          dealId: dealEmail.id,
          partyId,
          conversationId: ttConv,
          sourceKind: 'deal_inbound',
          sourceId: ttMsgFresh,
          sourceOccurredAt: new Date(Date.now() - 86_400_000).toISOString(),
          idempotencyKey: 'inv-tt-stale-context-stage',
          contextMessageIds: [ttMsgOld, ttMsgFresh],
          items: { dealNote: { summary: 'Stale context text', nextStep: null, dueOn: null }, replyDraft: null, proposedTask: null },
        },
        { actor: { type: 'system', component: 'crm.dy_bundle.generate' }, orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });

    // Gate fails closed on direct unverified senderVerified=false, direct msg_verified=false, and intent='spam'.
    const directIdent = randomUUID();
    const directConv = randomUUID();
    const directMsg = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name, party_id)
       VALUES ($1, $2, 'facebook', $3, 'Khach Direct', $4)`,
      [o.orgId, directIdent, extDirectMsgId, partyId],
    );
    await rows(
      `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, party_linked_by, sender_unverified, status, last_seq, last_message_at, last_inbound_at)
       VALUES ($1, $2, $3, 'direct', 'th-direct-gate', $4, $5, 'person', false, 'new', 1, now(), now())`,
      [o.orgId, directConv, o.directConn, directIdent, partyId],
    );
    await rows(
      `INSERT INTO ludy_kernel.conversation_message (org_id, id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, received_at, author_kind, body, sender_verified, tainted)
       VALUES ($1, $2, $3, $4, 'direct', 1, 'in', now(), now(), 'contact', 'Nhắn tin trực tiếp', NULL, true)`,
      [o.orgId, directMsg, directConv, o.directConn],
    );

    const directEventUnverified = await worker.query<{ outcome: string; skipReason: string | null }>(
      'crm.dy_bundle.evaluate',
      {
        sourceKind: 'deal_inbound',
        conversationId: directConv,
        messageId: directMsg,
        kind: 'direct',
        provider: 'facebook_page',
        partyId,
        occurredAt: new Date().toISOString(),
        isAutoReply: false,
        fromBot: false,
        senderVerified: false,
        isHistorySync: false,
      },
      { actor: { type: 'system', component: 'crm.dy_bundle.eval' }, orgId: o.orgId },
    );
    expect(directEventUnverified).toMatchObject({ outcome: 'skip', skipReason: 'unverified_sender' });

    const dealDirect = await o.deal(partyId, 'Deal Direct Spam Inv');
    await o.exec(o.owner, 'kernel.conversation.set_intent', { conversationId: directConv, intent: 'spam' });
    const spamEval = await worker.query<{ outcome: string; skipReason: string | null }>(
      'crm.dy_bundle.evaluate',
      {
        sourceKind: 'deal_inbound',
        conversationId: directConv,
        messageId: directMsg,
        kind: 'direct',
        provider: 'facebook_page',
        partyId,
        occurredAt: new Date().toISOString(),
        isAutoReply: false,
        fromBot: false,
        senderVerified: true,
        isHistorySync: false,
      },
      { actor: { type: 'system', component: 'crm.dy_bundle.eval' }, orgId: o.orgId },
    );
    expect(spamEval).toMatchObject({ outcome: 'skip', skipReason: 'filtered_spam' });

    const spamGenSource = await worker.query<{ ready: boolean; skipReason: string | null }>(
      'crm.dy_bundle.generate_source',
      {
        bundleKey: `builtin:deal_inbound:${directMsg}:${dealDirect.id}`,
        sourceKind: 'deal_inbound',
        sourceId: directMsg,
        dealId: dealDirect.id,
        partyId,
        conversationId: directConv,
        sourceOccurredAt: new Date().toISOString(),
      },
      { actor: { type: 'system', component: 'crm.dy_bundle.generate' }, orgId: o.orgId },
    );
    expect(spamGenSource).toMatchObject({ ready: false, skipReason: 'message_or_contact_changed' });

    await expect(
      rt.execute(
        'crm.mcp.dy_bundle_stage',
        {
          dealId: dealDirect.id,
          conversationId: directConv,
          sourceKind: 'deal_inbound',
          sourceId: directMsg,
          sourceSnapshotToken: await convSnapToken(o.orgId, o.engageActor, directConv),
          idempotencyKey: 'inv-spam-stage-refuse',
          dealNote: { summary: 'Spam thread should fail', nextStep: null, dueOn: null },
        },
        { actor: o.engageActor, orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ status: 422, code: 'CONVERSATION_KIND_INVALID' });

    // Even before intent='spam', unverified direct message row (sender_verified=false) fails generate_source.
    await o.exec(o.owner, 'kernel.conversation.set_intent', { conversationId: directConv, intent: null });
    await rows(`UPDATE ludy_kernel.conversation_message SET sender_verified = false WHERE org_id = $1 AND id = $2`, [
      o.orgId,
      directMsg,
    ]);
    const unverifiedDirectGen = await worker.query<{ ready: boolean; skipReason: string | null }>(
      'crm.dy_bundle.generate_source',
      {
        bundleKey: `builtin:deal_inbound:${directMsg}:${dealDirect.id}`,
        sourceKind: 'deal_inbound',
        sourceId: directMsg,
        dealId: dealDirect.id,
        partyId,
        conversationId: directConv,
        sourceOccurredAt: new Date().toISOString(),
      },
      { actor: { type: 'system', component: 'crm.dy_bundle.generate' }, orgId: o.orgId },
    );
    expect(unverifiedDirectGen).toMatchObject({ ready: false, skipReason: 'message_or_contact_changed' });
  });

  it('invalidates stale bundles on customer message edit and meeting minutes republish without breaking action item acceptance', async () => {
    const o = await setupOrg();
    const partyId = await o.party('Chị Lan Sửa Nội Dung', 'lan-edit@khach.test');
    await worker.execute(
      'kernel.conversation.ingest',
      {
        connectionId: o.directConn,
        events: [
          {
            kind: 'direct',
            threadId: 'th-edit-9313',
            messageId: 'ext-edit-m0',
            direction: 'in',
            contact: { id: 'lan-edit-fb', name: 'Chị Lan' },
            text: 'Tin nhắn đầu tiên không liên quan tới m1.',
            at: new Date(Date.now() - 180_000).toISOString(),
            verified: true,
          },
        ],
      },
      { actor: { type: 'system', component: 'inv-edit-ingest-m0' }, orgId: o.orgId },
    );
    const m0 = (
      await rows<{ id: string; conversation_id: string }>(
        `SELECT id, conversation_id FROM ludy_kernel.conversation_message
          WHERE org_id = $1 AND external_message_id = 'ext-edit-m0'`,
        [o.orgId],
      )
    )[0]!;
    await rows(
      `UPDATE ludy_kernel.conversation
          SET id = id, party_id = $2, party_linked_by = 'person', sender_unverified = false
        WHERE org_id = $1 AND id = $3`,
      [o.orgId, partyId, m0.conversation_id],
    );
    const dealEdit = await o.deal(partyId, 'Deal Edit Race', m0.conversation_id);
    const m0ConvToken = await convSnapToken(o.orgId, o.engageActor, m0.conversation_id);
    const appliedPriorM0 = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: dealEdit.id,
        conversationId: m0.conversation_id,
        sourceKind: 'deal_inbound',
        sourceId: m0.id,
        sourceSnapshotToken: m0ConvToken,
        idempotencyKey: 'inv-edit-applied-prior-m0',
        dealNote: { summary: 'Ghi chú độc lập từ tin m0 edit-m0-valid@khach.test', nextStep: null, dueOn: null },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );
    await o.exec(o.owner, 'crm.dy_bundle.approve', { bundleId: appliedPriorM0.id, applyItems: ['deal_note'] });

    await worker.execute(
      'kernel.conversation.ingest',
      {
        connectionId: o.directConn,
        events: [
          {
            kind: 'direct',
            threadId: 'th-edit-9313',
            messageId: 'ext-edit-m1',
            direction: 'in',
            contact: { id: 'lan-edit-fb', name: 'Chị Lan' },
            text: 'OLD_M1_PRICE báo giá gói cơ bản giúp em.',
            at: new Date(Date.now() - 120_000).toISOString(),
            verified: true,
          },
          {
            kind: 'direct',
            threadId: 'th-edit-9313',
            messageId: 'ext-edit-m2',
            direction: 'in',
            contact: { id: 'lan-edit-fb', name: 'Chị Lan' },
            text: 'Cập nhật giúp em sớm trong hôm nay nhé.',
            at: new Date(Date.now() - 60_000).toISOString(),
            verified: true,
          },
          {
            kind: 'direct',
            threadId: 'th-edit-race-9313',
            messageId: 'ext-edit-race-1',
            direction: 'in',
            contact: { id: 'lan-edit-race-fb', name: 'Chị Lan Race' },
            text: 'OLD_RACE_PRICE báo giá gói cơ bản giúp em.',
            at: new Date(Date.now() - 90_000).toISOString(),
            verified: true,
          },
        ],
      },
      { actor: { type: 'system', component: 'inv-edit-ingest' }, orgId: o.orgId },
    );
    const msgs = await rows<{ id: string; conversation_id: string; external_message_id: string }>(
      `SELECT id, conversation_id, external_message_id
         FROM ludy_kernel.conversation_message
        WHERE org_id = $1 AND external_message_id = ANY($2::text[])`,
      [o.orgId, ['ext-edit-m1', 'ext-edit-m2', 'ext-edit-race-1']],
    );
    const m1 = msgs.find((r) => r.external_message_id === 'ext-edit-m1')!;
    const m2 = msgs.find((r) => r.external_message_id === 'ext-edit-m2')!;
    const mRace = msgs.find((r) => r.external_message_id === 'ext-edit-race-1')!;
    expect(m1.conversation_id).toBe(m0.conversation_id);
    expect(m2.conversation_id).toBe(m1.conversation_id);
    expect(mRace.conversation_id).not.toBe(m1.conversation_id);
    await rows(
      `UPDATE ludy_kernel.conversation
          SET id = id, party_id = $2, party_linked_by = 'person', sender_unverified = false
        WHERE org_id = $1 AND id = $3`,
      [o.orgId, partyId, mRace.conversation_id],
    );

    // Stage dependent non-pending (applied, dismissed, partially_applied, expired) and pending (builtin + MCP) bundles
    // anchored on or referencing m1, while appliedPriorM0 remains anchored only on m0.
    const m1ConvPreEditToken = await convSnapToken(o.orgId, o.engageActor, m1.conversation_id);
    const appliedDependentM1 = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: dealEdit.id,
        conversationId: m1.conversation_id,
        sourceKind: 'deal_inbound',
        sourceId: m1.id,
        sourceSnapshotToken: m1ConvPreEditToken,
        idempotencyKey: 'inv-edit-applied-m1',
        dealNote: { summary: 'OLD_M1_PRICE edit-v1-leak@khach.test ghi chú đã áp dụng V1', nextStep: null, dueOn: null },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );
    await o.exec(o.owner, 'crm.dy_bundle.approve', { bundleId: appliedDependentM1.id, applyItems: ['deal_note'] });

    const appliedConvScopedMcp = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: dealEdit.id,
        conversationId: m1.conversation_id,
        sourceKind: 'deal_inbound',
        sourceId: m1.conversation_id,
        sourceSnapshotToken: m1ConvPreEditToken,
        idempotencyKey: 'inv-edit-applied-conv-mcp',
        dealNote: { summary: 'OLD_M1_PRICE edit-v1-leak@khach.test ghi chú MCP conv V1', nextStep: null, dueOn: null },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );
    await o.exec(o.owner, 'crm.dy_bundle.approve', { bundleId: appliedConvScopedMcp.id, applyItems: ['deal_note'] });

    const dismissedDependentM1 = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: dealEdit.id,
        conversationId: m1.conversation_id,
        sourceKind: 'deal_inbound',
        sourceId: m1.id,
        sourceSnapshotToken: m1ConvPreEditToken,
        idempotencyKey: 'inv-edit-dismissed-m1',
        dealNote: { summary: 'OLD_M1_PRICE edit-v1-leak@khach.test gợi ý đã bỏ qua V1', nextStep: null, dueOn: null },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );
    await o.exec(o.owner, 'crm.dy_bundle.dismiss', { bundleId: dismissedDependentM1.id });

    const partialDependentM1 = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: dealEdit.id,
        conversationId: m1.conversation_id,
        sourceKind: 'deal_inbound',
        sourceId: m1.id,
        sourceSnapshotToken: m1ConvPreEditToken,
        idempotencyKey: 'inv-edit-partial-m1',
        dealNote: { summary: 'OLD_M1_PRICE edit-v1-leak@khach.test áp dụng một phần V1', nextStep: null, dueOn: null },
        proposedTask: { title: 'Việc còn pending từ V1', description: null, dueOn: null },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );
    await o.exec(o.owner, 'crm.dy_bundle.approve', { bundleId: partialDependentM1.id, applyItems: ['deal_note'] });

    const expiredDependentM1 = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: dealEdit.id,
        conversationId: m1.conversation_id,
        sourceKind: 'deal_inbound',
        sourceId: m1.id,
        sourceSnapshotToken: m1ConvPreEditToken,
        idempotencyKey: 'inv-edit-expired-m1',
        dealNote: { summary: 'OLD_M1_PRICE edit-v1-leak@khach.test gợi ý hết hạn V1', nextStep: null, dueOn: null },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );
    await withAdmin(async (admin) => {
      await admin.query('BEGIN');
      await admin.query("SET LOCAL session_replication_role = 'replica'");
      await admin.query(
        `UPDATE ludy_crm.dy_action_bundle
            SET status = 'expired',
                expires_at = now() - interval '1 day'
          WHERE org_id = $1 AND id = $2`,
        [o.orgId, expiredDependentM1.id],
      );
      await admin.query('COMMIT');
    });

    const pendingContextBuiltin = await worker.execute<{ created: boolean; bundle: { id: string } }>(
      'crm.dy_bundle.stage',
      {
        dealId: dealEdit.id,
        partyId,
        conversationId: m1.conversation_id,
        sourceKind: 'deal_inbound',
        sourceId: m2.id,
        sourceOccurredAt: new Date().toISOString(),
        idempotencyKey: 'inv-edit-ctx-pending',
        contextMessageIds: [m1.id, m2.id],
        items: { dealNote: { summary: 'OLD_M1_PRICE edit-v1-leak@khach.test cần gửi báo giá', nextStep: null, dueOn: null }, replyDraft: null, proposedTask: null },
      },
      { actor: { type: 'system', component: 'crm.dy_bundle.generate' }, orgId: o.orgId },
    );
    const pendingMcp = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: dealEdit.id,
        conversationId: m1.conversation_id,
        sourceKind: 'deal_inbound',
        sourceId: m1.conversation_id,
        sourceSnapshotToken: m1ConvPreEditToken,
        idempotencyKey: 'inv-edit-mcp-pending',
        replyDraft: { subject: 'Re', body: 'OLD_M1_PRICE edit-v1-leak@khach.test phản hồi', conversationId: m1.conversation_id },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );

    // Concurrent edit of mRace mid-AI generation on its own conversation rejects late stage with CONTENT_CHANGED (skip_source_changed),
    // and editing m1 scrubs ALL dependent bundles across every status (preserving appliedPriorM0 anchored solely on m0).
    const editMeter: AiMeter = { admit: async () => undefined, record: async () => undefined };
    const dealGenEdit = await o.deal(partyId, 'Deal Edit Mid-AI', mRace.conversation_id);
    const editGenRes = await runDyBundleGenerate(
      {
        runtime: worker,
        meter: editMeter,
        dyBundleWriter: {
          generate: async (facts) => {
            await worker.execute(
              'kernel.conversation.ingest',
              {
                connectionId: o.directConn,
                events: [
                  {
                    kind: 'direct',
                    threadId: 'th-edit-race-9313',
                    messageId: 'ext-edit-race-1',
                    direction: 'in',
                    contact: { id: 'lan-edit-race-fb', name: 'Chị Lan Race' },
                    text: 'EDITED_RACE_ENTERPRISE đổi sang gói doanh nghiệp nhé.',
                    at: new Date().toISOString(),
                    edited: true,
                    verified: true,
                  },
                ],
              },
              { actor: { type: 'system', component: 'inv-edit-ingest-mid-ai' }, orgId: o.orgId },
            );
            return { kind: 'bundle', draft: buildFallbackDyBundle(facts) };
          },
        },
      },
      {
        orgId: o.orgId,
        bundleKey: `builtin:deal_inbound:${mRace.id}:${dealGenEdit.id}:race`,
        sourceKind: 'deal_inbound',
        sourceId: mRace.id,
        dealId: dealGenEdit.id,
        partyId,
        conversationId: mRace.conversation_id,
        sourceOccurredAt: new Date().toISOString(),
      },
    );
    expect(editGenRes).toEqual({ outcome: 'skip_source_changed', created: false });
    expect(
      (await rows<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_crm.dy_action_bundle WHERE org_id = $1 AND deal_id = $2`, [o.orgId, dealGenEdit.id]))[0]?.n,
    ).toBe(0);

    await worker.execute(
      'kernel.conversation.ingest',
      {
        connectionId: o.directConn,
        events: [
          {
            kind: 'direct',
            threadId: 'th-edit-9313',
            messageId: 'ext-edit-m1',
            direction: 'in',
            contact: { id: 'lan-edit-fb', name: 'Chị Lan' },
            text: 'EDITED_M1_ENTERPRISE đổi sang gói doanh nghiệp nhé.',
            at: new Date().toISOString(),
            edited: true,
            verified: true,
          },
        ],
      },
      { actor: { type: 'system', component: 'inv-edit-ingest-m1' }, orgId: o.orgId },
    );

    const editBundleRows = await rows<{ id: string; status: string; decided_at: Date | null; items: unknown }>(
      `SELECT id, status, decided_at, items FROM ludy_crm.dy_action_bundle WHERE org_id = $1 AND id = ANY($2::uuid[])`,
      [
        o.orgId,
        [
          appliedPriorM0.id,
          appliedDependentM1.id,
          appliedConvScopedMcp.id,
          dismissedDependentM1.id,
          partialDependentM1.id,
          expiredDependentM1.id,
          pendingContextBuiltin.bundle.id,
          pendingMcp.id,
        ],
      ],
    );
    expect(editBundleRows.find((r) => r.id === appliedPriorM0.id)?.status).toBe('applied');
    expect(JSON.stringify(editBundleRows.find((r) => r.id === appliedPriorM0.id)?.items)).toContain('Ghi chú độc lập từ tin m0');
    expect(editBundleRows.find((r) => r.id === appliedDependentM1.id)?.status).toBe('applied');
    expect(editBundleRows.find((r) => r.id === appliedDependentM1.id)?.decided_at).not.toBeNull();
    expect(editBundleRows.find((r) => r.id === appliedDependentM1.id)?.items).toEqual(SENTINEL_ITEMS_OBJ);
    expect(editBundleRows.find((r) => r.id === appliedConvScopedMcp.id)?.status).toBe('applied');
    expect(editBundleRows.find((r) => r.id === appliedConvScopedMcp.id)?.decided_at).not.toBeNull();
    expect(editBundleRows.find((r) => r.id === appliedConvScopedMcp.id)?.items).toEqual(SENTINEL_ITEMS_OBJ);
    expect(editBundleRows.find((r) => r.id === dismissedDependentM1.id)?.status).toBe('dismissed');
    expect(editBundleRows.find((r) => r.id === dismissedDependentM1.id)?.decided_at).not.toBeNull();
    expect(editBundleRows.find((r) => r.id === dismissedDependentM1.id)?.items).toEqual(SENTINEL_ITEMS_OBJ);
    expect(editBundleRows.find((r) => r.id === partialDependentM1.id)?.status).toBe('partially_applied');
    expect(editBundleRows.find((r) => r.id === partialDependentM1.id)?.decided_at).not.toBeNull();
    expect(editBundleRows.find((r) => r.id === partialDependentM1.id)?.items).toEqual(SENTINEL_ITEMS_OBJ);
    expect(editBundleRows.find((r) => r.id === expiredDependentM1.id)?.status).toBe('expired');
    expect(editBundleRows.find((r) => r.id === expiredDependentM1.id)?.decided_at).toBeNull();
    expect(editBundleRows.find((r) => r.id === expiredDependentM1.id)?.items).toEqual(SENTINEL_ITEMS_OBJ);
    expect(editBundleRows.find((r) => r.id === pendingContextBuiltin.bundle.id)?.status).toBe('dismissed');
    expect(editBundleRows.find((r) => r.id === pendingContextBuiltin.bundle.id)?.items).toEqual(SENTINEL_ITEMS_OBJ);
    expect(editBundleRows.find((r) => r.id === pendingMcp.id)?.status).toBe('dismissed');
    expect(editBundleRows.find((r) => r.id === pendingMcp.id)?.items).toEqual(SENTINEL_ITEMS_OBJ);

    // Grant o.member conversation read access AFTER m1 was edited: crm.dy_bundle.list across all statuses
    // never leaks V1 text from edited source/context messages while preserving unrelated m0 bundles & scrubbed tombstones.
    await rows(
      `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, granted_by)
       VALUES ($1, $2, 'desk.agent', $3) ON CONFLICT DO NOTHING`,
      [o.orgId, o.member, o.owner],
    );
    await rows(
      `INSERT INTO ludy_kernel.channel_access (org_id, channel_connection_id, user_id, created_by)
       VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
      [o.orgId, o.directConn, o.member, o.owner],
    );
    expect((await o.query<DyBundleListOutput>(o.member, 'crm.dy_bundle.list', { dealId: dealEdit.id, status: 'pending' })).bundles).toEqual([]);
    for (const st of [undefined, 'applied', 'dismissed', 'partially_applied', 'expired'] as const) {
      const listed = await o.query<DyBundleListOutput>(o.member, 'crm.dy_bundle.list', {
        dealId: dealEdit.id,
        ...(st ? { status: st } : {}),
      });
      expect(JSON.stringify(listed.bundles)).not.toContain('OLD_M1_PRICE');
    }
    const postEditApplied = await o.query<DyBundleListOutput>(o.member, 'crm.dy_bundle.list', {
      dealId: dealEdit.id,
      status: 'applied',
    });
    expect(postEditApplied.bundles.find((b) => b.id === appliedPriorM0.id)?.items.dealNote?.summary).toBe(
      'Ghi chú độc lập từ tin m0 edit-m0-valid@khach.test',
    );
    expect(postEditApplied.bundles.find((b) => b.id === appliedDependentM1.id)?.items).toEqual(SENTINEL_ITEMS_OBJ);
    expect(postEditApplied.bundles.find((b) => b.id === appliedConvScopedMcp.id)?.items).toEqual(SENTINEL_ITEMS_OBJ);

    // kernel.personal_data.find (both CRM enabled and disabled, across owner & admin) and kernel.org.export.snapshot
    // must never leak edited V1 items across dismissed/applied/partially_applied/expired/pending bundles while preserving
    // independent m0 items and scrubbed tombstones.
    const assertEditPersonalDataFind = async () => {
      for (const finderId of [o.owner, o.admin]) {
        const findEditedV1 = await o.exec<{ matches: Array<{ column: string; rowId: string | null }> }>(
          finderId,
          'kernel.personal_data.find',
          { value: 'edit-v1-leak@khach.test' },
        );
        expect(findEditedV1.matches.filter((m) => m.column === 'ludy_crm.dy_action_bundle.items')).toEqual([]);
        const findPriorM0 = await o.exec<{ matches: Array<{ column: string; rowId: string | null }> }>(
          finderId,
          'kernel.personal_data.find',
          { value: 'edit-m0-valid@khach.test' },
        );
        expect(findPriorM0.matches.filter((m) => m.column === 'ludy_crm.dy_action_bundle.items').map((m) => m.rowId)).toEqual([
          appliedPriorM0.id,
        ]);
      }
    };
    await assertEditPersonalDataFind();

    await o.exec(o.owner, 'kernel.org.set_app', { module: 'crm', enabled: false });
    try {
      await assertEditPersonalDataFind();

      const editExportLines: string[] = [];
      await worker.stream(
        'kernel.org.export.snapshot',
        { table: 'crm.dy_action_bundle' },
        { actor: { type: 'system', component: 'export.edit.test' }, orgId: o.orgId },
        async (batch) => {
          const b = batch as { table: string; lines: string[] };
          editExportLines.push(...b.lines);
        },
      );
      for (const line of editExportLines) {
        expect(line).not.toContain('OLD_M1_PRICE');
        expect(line).not.toContain('edit-v1-leak@khach.test');
      }
      const editExportRows = editExportLines.map((line) => JSON.parse(line) as { id: string; status: string; items: unknown });
      for (const depId of [
        appliedDependentM1.id,
        appliedConvScopedMcp.id,
        dismissedDependentM1.id,
        partialDependentM1.id,
        expiredDependentM1.id,
        pendingContextBuiltin.bundle.id,
        pendingMcp.id,
      ]) {
        expect(editExportRows.find((r) => r.id === depId)?.items).toEqual(SENTINEL_ITEMS_OBJ);
      }
      expect(JSON.stringify(editExportRows.find((r) => r.id === appliedPriorM0.id)?.items)).toContain(
        'edit-m0-valid@khach.test',
      );
    } finally {
      await o.exec(o.owner, 'kernel.org.set_app', { module: 'crm', enabled: true });
    }

    // Stale V1 snapshot token read before m1 edit MUST be rejected with 409 CONTENT_CHANGED even with sourceId = convId.
    await expect(
      rt.execute(
        'crm.mcp.dy_bundle_stage',
        {
          dealId: dealEdit.id,
          conversationId: m1.conversation_id,
          sourceKind: 'deal_inbound',
          sourceId: m1.conversation_id,
          sourceSnapshotToken: m1ConvPreEditToken,
          idempotencyKey: 'inv-edit-mcp-stale-snap',
          dealNote: { summary: 'OLD_M1_PRICE stale note after edit', nextStep: null, dueOn: null },
        },
        { actor: o.engageActor, orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'CONTENT_CHANGED' });

    // Hiding a qualifying inbound message after context read rotates sourceSnapshotToken, rejects prior tokens with 409 CONTENT_CHANGED,
    // and hides un-scrubbed non-pending bundles referencing m1 at 0ms while keeping appliedPriorM0 (anchored on m0) visible.
    const m1ConvPostEditToken = await convSnapToken(o.orgId, o.engageActor, m1.conversation_id);
    expect(m1ConvPostEditToken).not.toBe(m1ConvPreEditToken);
    const appliedPostEdit = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: dealEdit.id,
        conversationId: m1.conversation_id,
        sourceKind: 'deal_inbound',
        sourceId: m1.id,
        sourceSnapshotToken: m1ConvPostEditToken,
        idempotencyKey: 'inv-hide-applied-m1',
        dealNote: { summary: 'POST_EDIT_HIDDEN_M1 mật', nextStep: null, dueOn: null },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );
    await o.exec(o.owner, 'crm.dy_bundle.approve', { bundleId: appliedPostEdit.id, applyItems: ['deal_note'] });
    const pendingHideDismiss = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: dealEdit.id,
        conversationId: m1.conversation_id,
        sourceKind: 'deal_inbound',
        sourceId: m1.id,
        sourceSnapshotToken: m1ConvPostEditToken,
        idempotencyKey: 'inv-hide-dismiss-m1',
        dealNote: { summary: 'POST_EDIT_HIDE_DISMISS_M1 mật', nextStep: null, dueOn: null },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );
    await rows(`UPDATE ludy_kernel.conversation_message SET hidden_at = now() WHERE org_id = $1 AND id = $2`, [
      o.orgId,
      m1.id,
    ]);
    expect(await convSnapToken(o.orgId, o.engageActor, m1.conversation_id)).not.toBe(m1ConvPostEditToken);
    await expect(o.exec(o.member, 'crm.dy_bundle.dismiss', { bundleId: pendingHideDismiss.id })).rejects.toMatchObject({
      status: 404,
      code: 'MESSAGE_NOT_FOUND',
    });
    const postHideApplied = await o.query<DyBundleListOutput>(o.member, 'crm.dy_bundle.list', {
      dealId: dealEdit.id,
      status: 'applied',
    });
    expect(postHideApplied.bundles.some((b) => b.id === appliedPostEdit.id)).toBe(false);
    expect(postHideApplied.bundles.some((b) => b.id === appliedPriorM0.id)).toBe(true);
    // Out-of-band source_version mismatch on un-scrubbed non-pending deal_inbound row is also hidden at 0ms by crm.dy_bundle.list.
    await rows(`UPDATE ludy_kernel.conversation_message SET body = 'Out-of-band body change V2' WHERE org_id = $1 AND id = $2`, [
      o.orgId,
      m0.id,
    ]);
    const postBodyChangeApplied = await o.query<DyBundleListOutput>(o.member, 'crm.dy_bundle.list', {
      dealId: dealEdit.id,
      status: 'applied',
    });
    expect(postBodyChangeApplied.bundles.some((b) => b.id === appliedPriorM0.id)).toBe(false);
    await expect(
      rt.execute(
        'crm.mcp.dy_bundle_stage',
        {
          dealId: dealEdit.id,
          conversationId: m1.conversation_id,
          sourceKind: 'deal_inbound',
          sourceId: m1.conversation_id,
          sourceSnapshotToken: m1ConvPostEditToken,
          idempotencyKey: 'inv-hide-mcp-stale-snap',
          dealNote: { summary: 'Hidden m1 stale token note', nextStep: null, dueOn: null },
        },
        { actor: o.engageActor, orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'CONTENT_CHANGED' });

    // Republishing meeting minutes immediately hides & rejects stale pending bundles and refreshes within debounce window,
    // while accepting an action item preserves valid pending bundles.
    const dealPub = await o.deal(partyId, 'Deal Republish Invalid');
    const mRepub = randomUUID();
    await rows(
      `INSERT INTO ludy_meetings.meeting (
         org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id,
         visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at,
         consent_notice_version, audio_retention_date, text_retention_date
       ) VALUES ($1, $2, 'Cuộc họp công bố lại', 'vi', now() - interval '2 hours', now() - interval '1 hour', 900, $3,
                 'org', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365)`,
      [o.orgId, mRepub, o.owner],
    );
    await rows(
      `INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, deal_id, created_by) VALUES ($1, $2, $3, $4)`,
      [o.orgId, mRepub, dealPub.id, o.owner],
    );
    const posCreated = await rt.execute<{ positionId: string }>(
      'kernel.position.create',
      { title: 'Sales Rep', module: 'kernel', roleKey: 'staff' },
      { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'kernel.position.assign',
      { id: posCreated.positionId, holder: { type: 'user', userId: o.member } },
      { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const posId = posCreated.positionId;
    await o.exec(o.owner, 'meetings.summary.save', {
      meetingId: mRepub,
      summary: 'Bản đầu: tạm tính chiết khấu 20%.',
      decisions: ['Tạm giữ ưu đãi'],
    });
    const aiItem = await o.exec<{ itemId: string }>(o.owner, 'meetings.action_item.create', {
      meetingId: mRepub,
      title: 'Gửi hợp đồng bản thảo',
      who: 'Minh',
      whoUserId: null,
      when: 'Thứ Hai',
      whenDate: null,
      transcriptSeconds: 45,
    });
    await o.exec(o.owner, 'meetings.result.publish', { meetingId: mRepub, confirmed: true });

    const pubEvents = await rows<{ id: string }>(
      `SELECT id FROM ludy_kernel.outbox_event
        WHERE org_id = $1 AND type = 'meetings.minutes.published' AND payload ->> 'meetingId' = $2
        ORDER BY created_at DESC, id DESC`,
      [o.orgId, mRepub],
    );
    const evalV1 = await runDyBundleEval(
      { runtime: worker, hasAiWriter: true, wakeEnabled: false },
      { orgId: o.orgId, eventId: pubEvents[0]!.id, sourceKind: 'meeting_published' },
    );
    expect(evalV1).toEqual({ outcome: 'queued_ai', staged: 0, queued: 1, woken: 0 });
    const genJobRows1 = await rows<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM ludy_kernel.outbox_event
        WHERE org_id = $1 AND type = 'crm.dy_bundle.generate_requested' AND payload ->> 'dealId' = $2
        ORDER BY created_at DESC, id DESC LIMIT 1`,
      [o.orgId, dealPub.id],
    );
    await runDyBundleGenerate(
      {
        runtime: worker,
        meter: editMeter,
        dyBundleWriter: {
          generate: async () => ({
            kind: 'bundle',
            draft: {
              dealNote: { summary: 'Bản đầu: chiết khấu 20%', nextStep: 'Xác nhận chiết khấu', dueOn: null },
              replyDraft: null,
              proposedTask: null,
            },
          }),
        },
      },
      { orgId: o.orgId, ...(genJobRows1[0]!.payload as Record<string, unknown>) } as Parameters<typeof runDyBundleGenerate>[1],
    );
    const repubV1Token = await meetingSnapToken(o.orgId, o.engageActor, dealPub.id, mRepub);
    const mcpPubV1 = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: dealPub.id,
        sourceKind: 'meeting_published',
        sourceId: mRepub,
        sourceSnapshotToken: repubV1Token,
        idempotencyKey: 'inv-repub-mcp-v1',
        dealNote: { summary: 'MCP bản đầu 20%', nextStep: null, dueOn: null },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );

    // Grant token lacking `ludy.read` scope fails closed (never stages a meeting bundle with NULL source_version).
    const writeOnlyActor: UserActor = {
      ...o.engageActor,
      mcp: {
        ...o.engageActor.mcp!,
        scopes: ['ludy.engage.write'],
      },
    };
    await expect(
      rt.execute(
        'crm.mcp.dy_bundle_stage',
        {
          dealId: dealPub.id,
          sourceKind: 'meeting_published',
          sourceId: mRepub,
          sourceSnapshotToken: repubV1Token,
          idempotencyKey: 'inv-repub-write-only-refused',
          dealNote: { summary: 'Must refuse without minutesVersion', nextStep: null, dueOn: null },
        },
        { actor: writeOnlyActor, orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ status: 404, code: 'MEETING_NOT_FOUND' });

    // Accepting a published action item does NOT invalidate valid pending bundles.
    await o.exec(o.member, 'meetings.action_item.accept', {
      itemId: aiItem.itemId,
      confirmed: true,
      title: 'Gửi hợp đồng bản thảo',
      due: null,
      positionId: posId,
    });
    const preRepubList = await o.query<DyBundleListOutput>(o.member, 'crm.dy_bundle.list', { dealId: dealPub.id });
    expect(preRepubList.bundles).toHaveLength(2);
    const v1BuiltinId = preRepubList.bundles.find((b) => b.origin === 'builtin')!.id;
    const v1Versions = await rows<{ id: string; source_version: string | null }>(
      `SELECT id, source_version FROM ludy_crm.dy_action_bundle WHERE org_id = $1 AND id = ANY($2::uuid[])`,
      [o.orgId, [v1BuiltinId, mcpPubV1.id]],
    );
    const mcpV1Row = v1Versions.find((r) => r.id === mcpPubV1.id);
    const builtinV1Row = v1Versions.find((r) => r.id === v1BuiltinId);
    expect(mcpV1Row?.source_version).toMatch(/^[0-9a-f]{64}$/);
    expect(mcpV1Row?.source_version).toBe(builtinV1Row?.source_version);

    // Recorder republishes corrected minutes -> list hides stale pending bundles at 0ms and approve throws CONTENT_CHANGED.
    await o.exec(o.owner, 'meetings.summary.save', {
      meetingId: mRepub,
      summary: 'Bản sửa chính thức: giữ nguyên giá niêm yết.',
      decisions: ['Không áp dụng chiết khấu 20%'],
    });
    await o.exec(o.owner, 'meetings.result.publish', { meetingId: mRepub, confirmed: true });

    expect((await o.query<DyBundleListOutput>(o.member, 'crm.dy_bundle.list', { dealId: dealPub.id })).bundles).toEqual([]);
    await expect(o.exec(o.member, 'crm.dy_bundle.approve', { bundleId: v1BuiltinId })).rejects.toMatchObject({
      status: 409,
      code: 'CONTENT_CHANGED',
    });
    await expect(o.exec(o.owner, 'crm.dy_bundle.approve', { bundleId: mcpPubV1.id })).rejects.toMatchObject({
      status: 409,
      code: 'CONTENT_CHANGED',
    });
    // Staging via MCP with stale V1 snapshot token after minutes republish MUST reject with 409 CONTENT_CHANGED.
    await expect(
      rt.execute(
        'crm.mcp.dy_bundle_stage',
        {
          dealId: dealPub.id,
          sourceKind: 'meeting_published',
          sourceId: mRepub,
          sourceSnapshotToken: repubV1Token,
          idempotencyKey: 'inv-repub-mcp-stale-v1-token',
          dealNote: { summary: 'MCP V1 20% discount after V2 publish', nextStep: null, dueOn: null },
        },
        { actor: o.engageActor, orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'CONTENT_CHANGED' });

    // Running eval on the new publish event dismisses & scrubs old pending bundles and queues fresh generation inside debounce window.
    const pubEvents2 = await rows<{ id: string }>(
      `SELECT id FROM ludy_kernel.outbox_event
        WHERE org_id = $1 AND type = 'meetings.minutes.published' AND payload ->> 'meetingId' = $2
        ORDER BY created_at DESC, id DESC LIMIT 1`,
      [o.orgId, mRepub],
    );
    const evalV2 = await runDyBundleEval(
      { runtime: worker, hasAiWriter: true, wakeEnabled: false },
      { orgId: o.orgId, eventId: pubEvents2[0]!.id, sourceKind: 'meeting_published' },
    );
    expect(evalV2).toEqual({ outcome: 'queued_ai', staged: 0, queued: 1, woken: 0 });

    const oldV1Rows = await rows<{ id: string; status: string; items: unknown }>(
      `SELECT id, status, items FROM ludy_crm.dy_action_bundle WHERE org_id = $1 AND id = ANY($2::uuid[])`,
      [o.orgId, [v1BuiltinId, mcpPubV1.id]],
    );
    for (const r of oldV1Rows) {
      expect(r.status).toBe('dismissed');
      expect(r.items).toEqual(SENTINEL_ITEMS_OBJ);
    }

    const genJobRows2 = await rows<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM ludy_kernel.outbox_event
        WHERE org_id = $1 AND type = 'crm.dy_bundle.generate_requested' AND payload ->> 'dealId' = $2
        ORDER BY created_at DESC, id DESC LIMIT 1`,
      [o.orgId, dealPub.id],
    );
    const genV2 = await runDyBundleGenerate(
      {
        runtime: worker,
        meter: editMeter,
        dyBundleWriter: {
          generate: async () => ({
            kind: 'bundle',
            draft: {
              dealNote: { summary: 'Bản sửa chính thức: giữ giá niêm yết.', nextStep: 'Chốt giá niêm yết', dueOn: null },
              replyDraft: null,
              proposedTask: null,
            },
          }),
        },
      },
      { orgId: o.orgId, ...(genJobRows2[0]!.payload as Record<string, unknown>) } as Parameters<typeof runDyBundleGenerate>[1],
    );
    expect(genV2).toEqual({ outcome: 'staged_ai', created: true });
    const postRepubList = await o.query<DyBundleListOutput>(o.member, 'crm.dy_bundle.list', {
      dealId: dealPub.id,
      status: 'pending',
    });
    expect(postRepubList.bundles).toHaveLength(1);
    const allPostRepubList = await o.query<DyBundleListOutput>(o.member, 'crm.dy_bundle.list', { dealId: dealPub.id });
    expect(allPostRepubList.bundles).toHaveLength(3);
    expect(allPostRepubList.bundles.filter((b) => b.status === 'dismissed').map((b) => b.items)).toEqual([
      SENTINEL_ITEMS_OBJ,
      SENTINEL_ITEMS_OBJ,
    ]);
    const approvedV2 = await o.exec<DyBundleApproveOutput>(o.member, 'crm.dy_bundle.approve', { bundleId: postRepubList.bundles[0]!.id });
    expect(approvedV2.bundle.status).toBe('applied');

    // Non-pending V1 bundles (dismissed, applied, partially_applied, expired) are hidden at 0ms from crm.dy_bundle.list on V2 republish
    // and scrubbed to SENTINEL_ITEMS_OBJ (while preserving status and decided_at) once invalidate_republished runs.
    const dealPubExtra = await o.deal(partyId, 'Deal Republish Non-Pending');
    const mRepubNp = randomUUID();
    await rows(
      `INSERT INTO ludy_meetings.meeting (
         org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id,
         visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at,
         consent_notice_version, audio_retention_date, text_retention_date
       ) VALUES ($1, $2, 'Cuộc họp công bố lại trạng thái đã xử lý', 'vi', now() - interval '2 hours', now() - interval '1 hour', 900, $3,
                 'org', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365)`,
      [o.orgId, mRepubNp, o.owner],
    );
    await rows(
      `INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, deal_id, created_by) VALUES ($1, $2, $3, $4)`,
      [o.orgId, mRepubNp, dealPubExtra.id, o.owner],
    );
    await o.exec(o.owner, 'meetings.summary.save', {
      meetingId: mRepubNp,
      summary: 'Bản V1 chưa rà soát: chiết khấu 40%.',
      decisions: ['Ưu đãi tạm thời'],
    });
    await o.exec(o.owner, 'meetings.result.publish', { meetingId: mRepubNp, confirmed: true });

    const npSnapToken = await meetingSnapToken(o.orgId, o.engageActor, dealPubExtra.id, mRepubNp);
    const npDismissed = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: dealPubExtra.id,
        sourceKind: 'meeting_published',
        sourceId: mRepubNp,
        sourceSnapshotToken: npSnapToken,
        idempotencyKey: 'inv-repub-np-dismissed',
        dealNote: { summary: 'V1_REMOVED_DISMISSED v1-repub-leak@khach.test mật', nextStep: null, dueOn: null },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );
    await o.exec(o.member, 'crm.dy_bundle.dismiss', { bundleId: npDismissed.id });
    const npApplied = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: dealPubExtra.id,
        sourceKind: 'meeting_published',
        sourceId: mRepubNp,
        sourceSnapshotToken: npSnapToken,
        idempotencyKey: 'inv-repub-np-applied',
        dealNote: { summary: 'V1_REMOVED_APPLIED v1-applied-leak@khach.test mật', nextStep: null, dueOn: null },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );
    await o.exec(o.member, 'crm.dy_bundle.approve', { bundleId: npApplied.id, applyItems: ['deal_note'] });
    const npPartial = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: dealPubExtra.id,
        sourceKind: 'meeting_published',
        sourceId: mRepubNp,
        sourceSnapshotToken: npSnapToken,
        idempotencyKey: 'inv-repub-np-partial',
        dealNote: { summary: 'V1_REMOVED_PARTIAL v1-repub-leak@khach.test mật', nextStep: null, dueOn: null },
        proposedTask: { title: 'Việc công khai chuẩn', description: null, dueOn: null },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );
    await o.exec(o.member, 'crm.dy_bundle.approve', { bundleId: npPartial.id, applyItems: ['deal_note'] });
    const npPending = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: dealPubExtra.id,
        sourceKind: 'meeting_published',
        sourceId: mRepubNp,
        sourceSnapshotToken: npSnapToken,
        idempotencyKey: 'inv-repub-np-pending',
        dealNote: { summary: 'V1_REMOVED_PENDING v1-repub-leak@khach.test mật', nextStep: null, dueOn: null },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );
    const npExpired = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: dealPubExtra.id,
        sourceKind: 'meeting_published',
        sourceId: mRepubNp,
        sourceSnapshotToken: npSnapToken,
        idempotencyKey: 'inv-repub-np-expired',
        dealNote: { summary: 'V1_REMOVED_EXPIRED v1-repub-leak@khach.test mật', nextStep: null, dueOn: null },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );
    await withAdmin(async (admin) => {
      await admin.query('BEGIN');
      await admin.query("SET LOCAL session_replication_role = 'replica'");
      await admin.query(
        `UPDATE ludy_crm.dy_action_bundle
            SET status = 'expired',
                expires_at = now() - interval '1 day'
          WHERE org_id = $1 AND id = $2`,
        [o.orgId, npExpired.id],
      );
      await admin.query('COMMIT');
    });

    await o.exec(o.owner, 'meetings.summary.save', {
      meetingId: mRepubNp,
      summary: 'Bản V2 đã sửa: giá niêm yết chuẩn.',
      decisions: ['Bản V2 sạch'],
    });
    await o.exec(o.owner, 'meetings.result.publish', { meetingId: mRepubNp, confirmed: true });

    // Immediate 0ms reads before invalidate_republished never expose un-scrubbed V1 text across any status,
    // including via kernel.personal_data.find (owner or admin) or offboarding kernel.org.export.snapshot even while
    // the CRM app is turned off, while live V2-versioned bundles stay visible/exported.
    expect((await o.query<DyBundleListOutput>(o.member, 'crm.dy_bundle.list', { dealId: dealPubExtra.id })).bundles).toEqual([]);
    expect((await o.query<DyBundleListOutput>(o.member, 'crm.dy_bundle.list', { dealId: dealPubExtra.id, status: 'dismissed' })).bundles).toEqual([]);
    expect((await o.query<DyBundleListOutput>(o.member, 'crm.dy_bundle.list', { dealId: dealPubExtra.id, status: 'applied' })).bundles).toEqual([]);
    expect((await o.query<DyBundleListOutput>(o.member, 'crm.dy_bundle.list', { dealId: dealPubExtra.id, status: 'partially_applied' })).bundles).toEqual([]);
    expect((await o.query<DyBundleListOutput>(o.member, 'crm.dy_bundle.list', { dealId: dealPubExtra.id, status: 'expired' })).bundles).toEqual([]);
    // Revalidate current minutesVersion in crm.dy_bundle.dismiss before returning bundle items: stale V1 bundle rejects cleanly.
    await expect(o.exec(o.member, 'crm.dy_bundle.dismiss', { bundleId: npPending.id })).rejects.toMatchObject({
      status: 409,
      code: 'CONTENT_CHANGED',
    });
    const npV2SnapToken = await meetingSnapToken(o.orgId, o.engageActor, dealPubExtra.id, mRepubNp);
    const npCurrentV2 = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: dealPubExtra.id,
        sourceKind: 'meeting_published',
        sourceId: mRepubNp,
        sourceSnapshotToken: npV2SnapToken,
        idempotencyKey: 'inv-repub-np-current-v2',
        dealNote: { summary: 'V2_CURRENT v2-valid-find@khach.test hợp lệ', nextStep: null, dueOn: null },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );

    const streamBundleExport = async () => {
      const lines: string[] = [];
      await worker.stream(
        'kernel.org.export.snapshot',
        { table: 'crm.dy_action_bundle' },
        { actor: { type: 'system', component: 'export.repub.test' }, orgId: o.orgId },
        async (batch) => {
          const b = batch as { table: string; lines: string[] };
          lines.push(...b.lines);
        },
      );
      return lines;
    };

    const unpubMeetingId = randomUUID();
    await rows(
      `INSERT INTO ludy_meetings.meeting (
         org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id,
         visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at,
         consent_notice_version, audio_retention_date, text_retention_date
       ) VALUES ($1, $2, 'Cuộc họp hủy công bố biên bản', 'vi', now() - interval '2 hours', now() - interval '1 hour', 900, $3,
                 'org', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365)`,
      [o.orgId, unpubMeetingId, o.owner],
    );
    await rows(
      `INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, deal_id, created_by) VALUES ($1, $2, $3, $4)`,
      [o.orgId, unpubMeetingId, dealPubExtra.id, o.owner],
    );
    await o.exec(o.owner, 'meetings.summary.save', {
      meetingId: unpubMeetingId,
      summary: 'Tóm tắt tạm trước khi rút lại.',
      decisions: ['Quyết định rút lại'],
    });
    await o.exec(o.owner, 'meetings.result.publish', { meetingId: unpubMeetingId, confirmed: true });
    const unpubBundle = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: dealPubExtra.id,
        sourceKind: 'meeting_published',
        sourceId: unpubMeetingId,
        sourceSnapshotToken: await meetingSnapToken(o.orgId, o.engageActor, dealPubExtra.id, unpubMeetingId),
        idempotencyKey: 'inv-repub-unpub-draft',
        dealNote: { summary: 'UNPUB_DRAFT_LEAK unpub-draft-leak@khach.test mật', nextStep: null, dueOn: null },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );
    await withAdmin(async (admin) => {
      await admin.query('BEGIN');
      await admin.query("SET LOCAL session_replication_role = 'replica'");
      await admin.query(
        `UPDATE ludy_meetings.meeting_result SET stage = 'draft' WHERE org_id = $1 AND meeting_id = $2`,
        [o.orgId, unpubMeetingId],
      );
      await admin.query('COMMIT');
    });

    await o.exec(o.owner, 'kernel.org.set_app', { module: 'crm', enabled: false });
    try {
      for (const finderId of [o.owner, o.admin]) {
        const staleFindV1 = await o.exec<{ matches: Array<{ column: string; rowId: string | null }> }>(
          finderId,
          'kernel.personal_data.find',
          { value: 'v1-repub-leak@khach.test' },
        );
        expect(staleFindV1.matches.filter((m) => m.column === 'ludy_crm.dy_action_bundle.items')).toEqual([]);
        const staleFindApplied = await o.exec<{ matches: Array<{ column: string; rowId: string | null }> }>(
          finderId,
          'kernel.personal_data.find',
          { value: 'v1-applied-leak@khach.test' },
        );
        expect(staleFindApplied.matches.filter((m) => m.column === 'ludy_crm.dy_action_bundle.items')).toEqual([]);
        const staleFindUnpub = await o.exec<{ matches: Array<{ column: string; rowId: string | null }> }>(
          finderId,
          'kernel.personal_data.find',
          { value: 'unpub-draft-leak@khach.test' },
        );
        expect(staleFindUnpub.matches.filter((m) => m.column === 'ludy_crm.dy_action_bundle.items')).toEqual([]);
      }
      const liveFindV2 = await o.exec<{ matches: Array<{ column: string; rowId: string | null }> }>(
        o.admin,
        'kernel.personal_data.find',
        { value: 'v2-valid-find@khach.test' },
      );
      expect(liveFindV2.matches.filter((m) => m.column === 'ludy_crm.dy_action_bundle.items').map((m) => m.rowId)).toEqual([
        npCurrentV2.id,
      ]);

      const exportPreLines = await streamBundleExport();
      const exportPreIds = exportPreLines.map((line) => (JSON.parse(line) as { id: string }).id);
      for (const hiddenId of [npPending.id, npDismissed.id, npApplied.id, npPartial.id, npExpired.id, unpubBundle.id]) {
        expect(exportPreIds).not.toContain(hiddenId);
      }
      expect(exportPreIds).toContain(npCurrentV2.id);
      for (const line of exportPreLines) {
        expect(line).not.toContain('V1_REMOVED_');
        expect(line).not.toContain('v1-repub-leak@khach.test');
        expect(line).not.toContain('v1-applied-leak@khach.test');
        expect(line).not.toContain('unpub-draft-leak@khach.test');
      }
    } finally {
      await o.exec(o.owner, 'kernel.org.set_app', { module: 'crm', enabled: true });
    }

    // A stale invalidate_republished invocation carrying a superseded currentVersion re-reads live minutesVersion under lock,
    // scrubbing stale V1 rows cleanly while preserving npCurrentV2 whose source_version matches the current live version.
    const staleInvRes = await worker.execute<{ invalidated: number }>(
      'crm.dy_bundle.invalidate_republished',
      { meetingId: mRepubNp, currentVersion: 'stale-v1-version-from-prior-eval' },
      { actor: { type: 'system', component: 'crm.dy_bundle.eval' }, orgId: o.orgId },
    );
    expect(staleInvRes.invalidated).toBe(5);
    const v2RowAfterStale = (
      await rows<{ status: string; items: unknown }>(
        `SELECT status, items FROM ludy_crm.dy_action_bundle WHERE org_id = $1 AND id = $2`,
        [o.orgId, npCurrentV2.id],
      )
    )[0]!;
    expect(v2RowAfterStale.status).toBe('pending');
    expect(JSON.stringify(v2RowAfterStale.items)).toContain('v2-valid-find@khach.test');

    const pubEventsNp = await rows<{ id: string }>(
      `SELECT id FROM ludy_kernel.outbox_event
        WHERE org_id = $1 AND type = 'meetings.minutes.published' AND payload ->> 'meetingId' = $2
        ORDER BY created_at DESC, id DESC LIMIT 1`,
      [o.orgId, mRepubNp],
    );
    await runDyBundleEval(
      { runtime: worker, hasAiWriter: false, wakeEnabled: false },
      { orgId: o.orgId, eventId: pubEventsNp[0]!.id, sourceKind: 'meeting_published' },
    );

    const npRowsAfter = await rows<{ id: string; status: string; decided_at: Date | null; items: unknown }>(
      `SELECT id, status, decided_at, items FROM ludy_crm.dy_action_bundle WHERE org_id = $1 AND id = ANY($2::uuid[])`,
      [o.orgId, [npPending.id, npDismissed.id, npApplied.id, npPartial.id, npExpired.id]],
    );
    expect(npRowsAfter.find((r) => r.id === npPending.id)?.status).toBe('dismissed');
    expect(npRowsAfter.find((r) => r.id === npPending.id)?.decided_at).not.toBeNull();
    expect(npRowsAfter.find((r) => r.id === npPending.id)?.items).toEqual(SENTINEL_ITEMS_OBJ);
    expect(npRowsAfter.find((r) => r.id === npDismissed.id)?.status).toBe('dismissed');
    expect(npRowsAfter.find((r) => r.id === npDismissed.id)?.decided_at).not.toBeNull();
    expect(npRowsAfter.find((r) => r.id === npDismissed.id)?.items).toEqual(SENTINEL_ITEMS_OBJ);
    expect(npRowsAfter.find((r) => r.id === npApplied.id)?.status).toBe('applied');
    expect(npRowsAfter.find((r) => r.id === npApplied.id)?.decided_at).not.toBeNull();
    expect(npRowsAfter.find((r) => r.id === npApplied.id)?.items).toEqual(SENTINEL_ITEMS_OBJ);
    expect(npRowsAfter.find((r) => r.id === npPartial.id)?.status).toBe('partially_applied');
    expect(npRowsAfter.find((r) => r.id === npPartial.id)?.decided_at).not.toBeNull();
    expect(npRowsAfter.find((r) => r.id === npPartial.id)?.items).toEqual(SENTINEL_ITEMS_OBJ);
    expect(npRowsAfter.find((r) => r.id === npExpired.id)?.status).toBe('expired');
    expect(npRowsAfter.find((r) => r.id === npExpired.id)?.decided_at).toBeNull();
    expect(npRowsAfter.find((r) => r.id === npExpired.id)?.items).toEqual(SENTINEL_ITEMS_OBJ);

    // Once invalidate_republished has scrubbed V1 bundles to SENTINEL_ITEMS_OBJ, offboarding export includes the
    // scrubbed zero-PII tombstones alongside npCurrentV2 while still excluding unpubBundle and leaking zero V1 text.
    const exportPostLines = await streamBundleExport();
    const exportPostRows = exportPostLines.map((line) => JSON.parse(line) as { id: string; status: string; items: unknown });
    for (const tombstoneId of [npPending.id, npDismissed.id, npApplied.id, npPartial.id, npExpired.id]) {
      const exportedRow = exportPostRows.find((r) => r.id === tombstoneId);
      expect(exportedRow?.items).toEqual(SENTINEL_ITEMS_OBJ);
    }
    expect(exportPostRows.some((r) => r.id === npCurrentV2.id)).toBe(true);
    expect(exportPostRows.some((r) => r.id === unpubBundle.id)).toBe(false);
    for (const line of exportPostLines) {
      expect(line).not.toContain('V1_REMOVED_');
      expect(line).not.toContain('v1-repub-leak@khach.test');
      expect(line).not.toContain('v1-applied-leak@khach.test');
      expect(line).not.toContain('unpub-draft-leak@khach.test');
    }

    const npListAfter = await o.query<DyBundleListOutput>(o.member, 'crm.dy_bundle.list', { dealId: dealPubExtra.id });
    const npTombstones = npListAfter.bundles.filter(
      (row) => row.id === npDismissed.id || row.id === npApplied.id || row.id === npPartial.id,
    );
    expect(npTombstones.map((b) => b.id).sort()).toEqual([npDismissed.id, npApplied.id, npPartial.id].sort());
    for (const b of npTombstones) {
      expect(b.items).toEqual(SENTINEL_ITEMS_OBJ);
    }
    const npExpListAfter = await o.query<DyBundleListOutput>(o.member, 'crm.dy_bundle.list', {
      dealId: dealPubExtra.id,
      status: 'expired',
    });
    expect(npExpListAfter.bundles.map((b) => ({ id: b.id, items: b.items }))).toEqual([
      { id: npExpired.id, items: SENTINEL_ITEMS_OBJ },
    ]);

    // MCP deal_inbound stage serializes via SHARED crm.dy_bundle_conv lock against concurrent provider message removal.
    const convRaceToken = await convSnapToken(o.orgId, o.engageActor, m1.conversation_id);
    let mcpInboundRaceOutcome: Promise<{ ok: true } | { ok: false; error: unknown }> | null = null;
    await inUserSql(o.owner, o.orgId, async (c) => {
      await c.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))', [
        dyBundleConversationAdvisoryKey(o.orgId, m1.conversation_id),
      ]);
      mcpInboundRaceOutcome = rt
        .execute(
          'crm.mcp.dy_bundle_stage',
          {
            dealId: dealEdit.id,
            conversationId: m1.conversation_id,
            sourceKind: 'deal_inbound',
            sourceId: m2.id,
            sourceSnapshotToken: convRaceToken,
            idempotencyKey: 'inv-mcp-conv-lock-race',
            dealNote: { summary: 'Race MCP inbound text', nextStep: null, dueOn: null },
          },
          { actor: o.engageActor, orgId: o.orgId },
        )
        .then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ ok: false as const, error }),
        );
      await waitForLockQuery('%pg_advisory_xact_lock_shared%');
      await withAdmin(async (admin) => {
        await admin.query(
          `UPDATE ludy_kernel.conversation_message SET body = '', platform_removed_at = now() WHERE org_id = $1 AND id = $2`,
          [o.orgId, m2.id],
        );
      });
    });
    const resolvedInboundRace = await mcpInboundRaceOutcome!;
    expect(resolvedInboundRace.ok).toBe(false);
    if (!resolvedInboundRace.ok) expect(resolvedInboundRace.error).toMatchObject({ status: 404, code: 'MESSAGE_NOT_FOUND' });
    expect(
      (
        await rows<{ id: string }>(
          `SELECT id FROM ludy_crm.dy_action_bundle WHERE org_id = $1 AND idempotency_key LIKE '%inv-mcp-conv-lock-race'`,
          [o.orgId],
        )
      ).length,
    ).toBe(0);

    // MCP meeting_published stage serializes via SHARED meetings.dy_bundle lock against concurrent meeting deletion.
    const meetingRaceToken = await meetingSnapToken(o.orgId, o.engageActor, dealPub.id, mRepub);
    let mcpMeetingRaceOutcome: Promise<{ ok: true } | { ok: false; error: unknown }> | null = null;
    await inUserSql(o.owner, o.orgId, async (c) => {
      await c.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))', [
        `meetings.dy_bundle:${o.orgId.toLowerCase()}:${mRepub.toLowerCase()}`,
      ]);
      mcpMeetingRaceOutcome = rt
        .execute(
          'crm.mcp.dy_bundle_stage',
          {
            dealId: dealPub.id,
            sourceKind: 'meeting_published',
            sourceId: mRepub,
            sourceSnapshotToken: meetingRaceToken,
            idempotencyKey: 'inv-mcp-meeting-lock-race',
            dealNote: { summary: 'Race MCP meeting text', nextStep: null, dueOn: null },
          },
          { actor: o.engageActor, orgId: o.orgId },
        )
        .then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ ok: false as const, error }),
        );
      await waitForLockQuery('%pg_advisory_xact_lock_shared%');
      await c.query('DELETE FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2', [o.orgId, mRepub]);
    });
    const resolvedMeetingRace = await mcpMeetingRaceOutcome!;
    expect(resolvedMeetingRace.ok).toBe(false);
    if (!resolvedMeetingRace.ok) expect(resolvedMeetingRace.error).toMatchObject({ status: 404, code: 'MEETING_NOT_FOUND' });
    expect(
      (
        await rows<{ id: string }>(
          `SELECT id FROM ludy_crm.dy_action_bundle WHERE org_id = $1 AND idempotency_key LIKE '%inv-mcp-meeting-lock-race'`,
          [o.orgId],
        )
      ).length,
    ).toBe(0);
  });

  it('serializes bundle staging and approval with personal_data.erase via party FOR SHARE locks', async () => {
    const o = await setupOrg();

    // Direction 1: stage locks party FOR SHARE first while blocked downstream on crm.dy_bundle_conv;
    // concurrent kernel.personal_data.erase waits on party FOR NO KEY UPDATE until commit, then scrubs the new bundle.
    const party1 = await o.party('Chị Lan Erase Race', 'lan-erase-race1@khach.test');
    const deal1 = await o.deal(party1, 'Deal Party Lock Race 1');
    const ident1 = randomUUID();
    const conv1 = randomUUID();
    const msg1 = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name, party_id)
       VALUES ($1, $2, 'email', 'lan-erase-race1@khach.test', 'Chị Lan Erase Race', $3)`,
      [o.orgId, ident1, party1],
    );
    await rows(
      `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, party_linked_by, sender_unverified, status, last_seq, last_message_at, last_inbound_at)
       VALUES ($1, $2, $3, 'email', 'th-party-lock-1', $4, $5, 'person', false, 'pending', 1, now(), now())`,
      [o.orgId, conv1, o.emailConn, ident1, party1],
    );
    await rows(
      `INSERT INTO ludy_kernel.conversation_message (
         org_id, id, conversation_id, channel_connection_id, kind, seq, direction, external_message_id, sent_at, received_at, author_kind, body, sender_verified, tainted
       ) VALUES ($1, $2, $3, $4, 'email', 1, 'in', 'ext-party-lock-1', now(), now(), 'contact', 'SECRET_PARTY_RACE_1 cần lưu ý', true, true)`,
      [o.orgId, msg1, conv1, o.emailConn],
    );

    const conv1Token = await convSnapToken(o.orgId, o.engageActor, conv1);
    let stageD1Outcome: Promise<{ ok: true; value: { id: string } } | { ok: false; error: unknown }> | null = null;
    let eraseD1Outcome: Promise<{ ok: true } | { ok: false; error: unknown }> | null = null;
    await inUserSql(o.owner, o.orgId, async (c) => {
      await c.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))', [
        dyBundleConversationAdvisoryKey(o.orgId, conv1),
      ]);
      stageD1Outcome = rt
        .execute<{ id: string }>(
          'crm.mcp.dy_bundle_stage',
          {
            dealId: deal1.id,
            conversationId: conv1,
            sourceKind: 'deal_inbound',
            sourceId: msg1,
            sourceSnapshotToken: conv1Token,
            idempotencyKey: 'inv-party-lock-d1',
            dealNote: { summary: 'Chị Lan Erase Race ghi chú', nextStep: null, dueOn: null },
          },
          { actor: o.engageActor, orgId: o.orgId },
        )
        .then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        );
      await waitForLockQuery('%pg_advisory_xact_lock_shared%');
      eraseD1Outcome = rt
        .execute(
          'kernel.personal_data.erase',
          { value: 'lan-erase-race1@khach.test' },
          { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
        )
        .then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ ok: false as const, error }),
        );
      await waitForLockQuery('%pg_advisory_xact_lock(%');
    });
    const stageD1Res = await stageD1Outcome!;
    const eraseD1Res = await eraseD1Outcome!;
    expect(stageD1Res.ok).toBe(true);
    expect(eraseD1Res.ok).toBe(true);
    if (!stageD1Res.ok) throw stageD1Res.error;
    const d1Rows = await rows<{ status: string; conversation_id: string | null; items: unknown }>(
      `SELECT status, conversation_id, items FROM ludy_crm.dy_action_bundle WHERE org_id = $1 AND id = $2`,
      [o.orgId, stageD1Res.value.id],
    );
    expect(d1Rows[0]).toEqual({
      status: 'dismissed',
      conversation_id: null,
      items: SENTINEL_ITEMS_OBJ,
    });

    // Direct row-lock proof: holding FOR NO KEY UPDATE on party blocks stage directly on party FOR SHARE until commit.
    const partyDirect = await o.party('Anh Hùng Direct Lock', 'hung-direct-lock@khach.test');
    const dealDirect = await o.deal(partyDirect, 'Deal Direct Party Row Lock');
    const mDirect = randomUUID();
    await rows(
      `INSERT INTO ludy_meetings.meeting (
         org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id,
         visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at,
         consent_notice_version, audio_retention_date, text_retention_date
       ) VALUES ($1, $2, 'Cuộc họp direct party FOR SHARE', 'vi', now() - interval '2 hours', now() - interval '1 hour', 600, $3,
                 'org', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365)`,
      [o.orgId, mDirect, o.owner],
    );
    await rows(`INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, deal_id, created_by) VALUES ($1, $2, $3, $4)`, [
      o.orgId,
      mDirect,
      dealDirect.id,
      o.owner,
    ]);
    await o.exec(o.owner, 'meetings.summary.save', { meetingId: mDirect, summary: 'Kiểm tra khóa FOR SHARE trực tiếp.', decisions: [] });
    await o.exec(o.owner, 'meetings.result.publish', { meetingId: mDirect, confirmed: true });

    const directPartyToken = await meetingSnapToken(o.orgId, o.engageActor, dealDirect.id, mDirect);
    let directStageOutcome: Promise<{ ok: true } | { ok: false; error: unknown }> | null = null;
    await inAdminTx(async (admin) => {
      await admin.query('SELECT id FROM ludy_kernel.party WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [
        o.orgId,
        partyDirect,
      ]);
      directStageOutcome = rt
        .execute(
          'crm.mcp.dy_bundle_stage',
          {
            dealId: dealDirect.id,
            sourceKind: 'meeting_published',
            sourceId: mDirect,
            sourceSnapshotToken: directPartyToken,
            idempotencyKey: 'inv-party-direct-for-share',
            dealNote: { summary: 'Phải chờ FOR SHARE trên party', nextStep: null, dueOn: null },
          },
          { actor: o.engageActor, orgId: o.orgId },
        )
        .then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ ok: false as const, error }),
        );
      await waitForLockQuery('%FROM ludy_kernel.party%FOR SHARE%');
      await admin.query(
        `UPDATE ludy_kernel.party SET erased_at = now(), name = '[đã xóa]' WHERE org_id = $1 AND id = $2`,
        [o.orgId, partyDirect],
      );
    });
    const directStageRes = await directStageOutcome!;
    expect(directStageRes.ok).toBe(false);
    if (!directStageRes.ok) expect(directStageRes.error).toMatchObject({ status: 409, code: 'PARTY_ERASED' });

    // Direction 2: personal_data.erase holds crm.dy_bundle_party_erase and party2 FOR NO KEY UPDATE while blocked
    // on existing dy_action_bundle FOR UPDATE; concurrent stage and approve block cleanly and reject
    // with 409 PARTY_ERASED once erasure commits.
    const party2 = await o.party('Anh Tuấn Erase Race', 'tuan-erase-race2@khach.test');
    const deal2 = await o.deal(party2, 'Deal Party Lock Race 2');
    const mRace2 = randomUUID();
    await rows(
      `INSERT INTO ludy_meetings.meeting (
         org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id,
         visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at,
         consent_notice_version, audio_retention_date, text_retention_date
       ) VALUES ($1, $2, 'Cuộc họp kiểm tra party FOR SHARE', 'vi', now() - interval '2 hours', now() - interval '1 hour', 600, $3,
                 'org', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365)`,
      [o.orgId, mRace2, o.owner],
    );
    await rows(`INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, deal_id, created_by) VALUES ($1, $2, $3, $4)`, [
      o.orgId,
      mRace2,
      deal2.id,
      o.owner,
    ]);
    await o.exec(o.owner, 'meetings.summary.save', { meetingId: mRace2, summary: 'Xác nhận báo giá cùng Anh Tuấn.', decisions: [] });
    await o.exec(o.owner, 'meetings.result.publish', { meetingId: mRace2, confirmed: true });

    const mRace2Token = await meetingSnapToken(o.orgId, o.engageActor, deal2.id, mRace2);
    const existingBundle = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: deal2.id,
        sourceKind: 'meeting_published',
        sourceId: mRace2,
        sourceSnapshotToken: mRace2Token,
        idempotencyKey: 'inv-party-lock-d2-existing',
        dealNote: { summary: 'Ghi chú trước khi xóa', nextStep: null, dueOn: null },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );
    const approveBundle = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: deal2.id,
        sourceKind: 'meeting_published',
        sourceId: mRace2,
        sourceSnapshotToken: mRace2Token,
        idempotencyKey: 'inv-party-lock-d2-approve',
        proposedTask: { title: 'Gọi Anh Tuấn Erase Race', description: null, dueOn: null },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );

    let eraseD2Outcome: Promise<{ ok: true } | { ok: false; error: unknown }> | null = null;
    let stageD2Outcome: Promise<{ ok: true } | { ok: false; error: unknown }> | null = null;
    let approveD2Outcome: Promise<{ ok: true } | { ok: false; error: unknown }> | null = null;
    await inAdminTx(async (admin) => {
      await admin.query('SELECT id FROM ludy_crm.dy_action_bundle WHERE org_id = $1 AND id = $2 FOR UPDATE', [
        o.orgId,
        existingBundle.id,
      ]);
      eraseD2Outcome = rt
        .execute(
          'kernel.personal_data.erase',
          { value: 'tuan-erase-race2@khach.test' },
          { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
        )
        .then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ ok: false as const, error }),
        );
      await waitForLockQuery('%FROM ludy_crm.dy_action_bundle dab%');

      stageD2Outcome = rt
        .execute(
          'crm.mcp.dy_bundle_stage',
          {
            dealId: deal2.id,
            sourceKind: 'meeting_published',
            sourceId: mRace2,
            sourceSnapshotToken: mRace2Token,
            idempotencyKey: 'inv-party-lock-d2-new-stage',
            dealNote: { summary: 'Chờ party FOR SHARE phải từ chối', nextStep: null, dueOn: null },
          },
          { actor: o.engageActor, orgId: o.orgId },
        )
        .then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ ok: false as const, error }),
        );
      approveD2Outcome = o
        .exec(o.owner, 'crm.dy_bundle.approve', {
          bundleId: approveBundle.id,
          applyItems: ['proposed_task'],
        })
        .then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ ok: false as const, error }),
        );
      await waitForLockQuery('%pg_advisory_xact_lock_shared%', 2);
    });

    const [eraseD2Res, stageD2Res, approveD2Res] = await Promise.all([eraseD2Outcome!, stageD2Outcome!, approveD2Outcome!]);
    expect(eraseD2Res.ok).toBe(true);
    expect(stageD2Res.ok).toBe(false);
    if (!stageD2Res.ok) expect(stageD2Res.error).toMatchObject({ status: 409, code: 'PARTY_ERASED' });
    expect(approveD2Res.ok).toBe(false);
    if (!approveD2Res.ok) expect(approveD2Res.error).toMatchObject({ status: 409, code: 'PARTY_ERASED' });
    expect(
      (
        await rows<{ id: string }>(
          `SELECT id FROM ludy_crm.dy_action_bundle WHERE org_id = $1 AND idempotency_key LIKE '%inv-party-lock-d2-new-stage'`,
          [o.orgId],
        )
      ).length,
    ).toBe(0);
    expect(
      (
        await rows<{ id: string }>(
          `SELECT id FROM ludy_kernel.task WHERE org_id = $1 AND pg_catalog.lower(source_ref ->> 'id') = $2`,
          [o.orgId, mRace2],
        )
      ).length,
    ).toBe(0);

    // Merged duplicate erasure: erasing dupParty while keptParty stays intact scrubs existing keptParty-indexed
    // bundles derived from dealDup AND blocks both subsequent stage and approve with 409 PARTY_ERASED.
    const dupParty = await o.party('Chị Hoa Trùng', 'hoa-dup-race3@khach.test');
    const keptParty = await o.party('Chị Hoa Chính', 'hoa-kept-race3@khach.test');
    await o.exec(o.owner, 'kernel.party.mark_duplicate', { partyId: dupParty, keepId: keptParty });
    const dealDup = await o.deal(dupParty, 'Deal Merged Dup Party');
    const mDup = randomUUID();
    await rows(
      `INSERT INTO ludy_meetings.meeting (
         org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id,
         visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at,
         consent_notice_version, audio_retention_date, text_retention_date
       ) VALUES ($1, $2, 'Cuộc họp đối tác gộp trùng', 'vi', now() - interval '2 hours', now() - interval '1 hour', 600, $3,
                 'org', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365)`,
      [o.orgId, mDup, o.owner],
    );
    await rows(`INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, deal_id, created_by) VALUES ($1, $2, $3, $4)`, [
      o.orgId,
      mDup,
      dealDup.id,
      o.owner,
    ]);
    await o.exec(o.owner, 'meetings.summary.save', { meetingId: mDup, summary: 'Xác nhận tiếp tục trao đổi.', decisions: [] });
    await o.exec(o.owner, 'meetings.result.publish', { meetingId: mDup, confirmed: true });

    const mDupToken = await meetingSnapToken(o.orgId, o.engageActor, dealDup.id, mDup);
    const dupApproveBundle = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: dealDup.id,
        sourceKind: 'meeting_published',
        sourceId: mDup,
        sourceSnapshotToken: mDupToken,
        idempotencyKey: 'inv-party-lock-dup-existing',
        dealNote: { summary: 'Ghi chú đối tác trùng', nextStep: null, dueOn: null },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );

    await rt.execute(
      'kernel.personal_data.erase',
      { value: 'hoa-dup-race3@khach.test' },
      { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );

    const dupScrubbed = await rows<{ status: string; conversation_id: string | null; items: unknown }>(
      `SELECT status, conversation_id, items FROM ludy_crm.dy_action_bundle WHERE org_id = $1 AND id = $2`,
      [o.orgId, dupApproveBundle.id],
    );
    expect(dupScrubbed[0]).toEqual({
      status: 'dismissed',
      conversation_id: null,
      items: SENTINEL_ITEMS_OBJ,
    });
    expect(
      (await o.query<DyBundleListOutput>(o.owner, 'crm.dy_bundle.list', { dealId: dealDup.id, status: 'pending' })).bundles,
    ).toEqual([]);

    await expect(
      rt.execute(
        'crm.mcp.dy_bundle_stage',
        {
          dealId: dealDup.id,
          sourceKind: 'meeting_published',
          sourceId: mDup,
          sourceSnapshotToken: mDupToken,
          idempotencyKey: 'inv-party-lock-dup-after-erase',
          dealNote: { summary: 'Không được phép tạo sau khi xóa dup', nextStep: null, dueOn: null },
        },
        { actor: o.engageActor, orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'PARTY_ERASED' });
    await expect(
      o.exec(o.owner, 'crm.dy_bundle.approve', { bundleId: dupApproveBundle.id }),
    ).rejects.toMatchObject({ status: 409, code: 'BUNDLE_NOT_PENDING' });

    // Concurrent Direction 1 race with merged duplicate (dupRace4 -> keptRace4):
    // stage locks [dupRace4, keptRace4] FOR SHARE, commits dab.party_id = keptRace4, and concurrent
    // personal_data.erase on dup-race4@khach.test still wipes the newly inserted bundle via deal.party_id.
    const dupRace4 = await o.party('Anh Dũng Trùng Race', 'dung-dup-race4@khach.test');
    const keptRace4 = await o.party('Anh Dũng Chính Race', 'dung-kept-race4@khach.test');
    await o.exec(o.owner, 'kernel.party.mark_duplicate', { partyId: dupRace4, keepId: keptRace4 });
    const dealDupRace4 = await o.deal(dupRace4, 'Deal Merged Dup Race 4');
    const identDup4 = randomUUID();
    const convDup4 = randomUUID();
    const msgDup4 = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name, party_id)
       VALUES ($1, $2, 'email', 'dung-dup-race4@khach.test', 'Anh Dũng Trùng', $3)`,
      [o.orgId, identDup4, dupRace4],
    );
    await rows(
      `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, party_linked_by, sender_unverified, status, last_seq, last_message_at, last_inbound_at)
       VALUES ($1, $2, $3, 'email', 'th-dup-race-4', $4, $5, 'person', false, 'pending', 1, now(), now())`,
      [o.orgId, convDup4, o.emailConn, identDup4, dupRace4],
    );
    await rows(
      `INSERT INTO ludy_kernel.conversation_message (
         org_id, id, conversation_id, channel_connection_id, kind, seq, direction, external_message_id, sent_at, received_at, author_kind, body, sender_verified, tainted
       ) VALUES ($1, $2, $3, $4, 'email', 1, 'in', 'ext-dup-race-4', now(), now(), 'contact', 'SECRET_DUP_RACE_4 cần xóa sạch', true, true)`,
      [o.orgId, msgDup4, convDup4, o.emailConn],
    );

    const convDup4Token = await convSnapToken(o.orgId, o.engageActor, convDup4);
    let dupStageD1Outcome: Promise<{ ok: true; value: { id: string } } | { ok: false; error: unknown }> | null = null;
    let dupEraseD1Outcome: Promise<{ ok: true } | { ok: false; error: unknown }> | null = null;
    await inUserSql(o.owner, o.orgId, async (c) => {
      await c.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))', [
        dyBundleConversationAdvisoryKey(o.orgId, convDup4),
      ]);
      dupStageD1Outcome = rt
        .execute<{ id: string }>(
          'crm.mcp.dy_bundle_stage',
          {
            dealId: dealDupRace4.id,
            conversationId: convDup4,
            sourceKind: 'deal_inbound',
            sourceId: msgDup4,
            sourceSnapshotToken: convDup4Token,
            idempotencyKey: 'inv-party-lock-dup-d1',
            dealNote: { summary: 'Ghi chú nội bộ giữ tên khác', nextStep: null, dueOn: null },
          },
          { actor: o.engageActor, orgId: o.orgId },
        )
        .then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        );
      await waitForLockQuery('%pg_advisory_xact_lock_shared%');
      dupEraseD1Outcome = rt
        .execute(
          'kernel.personal_data.erase',
          { value: 'dung-dup-race4@khach.test' },
          { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
        )
        .then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ ok: false as const, error }),
        );
      await waitForLockQuery('%pg_advisory_xact_lock(%');
    });
    const dupStageD1Res = await dupStageD1Outcome!;
    const dupEraseD1Res = await dupEraseD1Outcome!;
    expect(dupStageD1Res.ok).toBe(true);
    expect(dupEraseD1Res.ok).toBe(true);
    if (!dupStageD1Res.ok) throw dupStageD1Res.error;
    const dupD1Rows = await rows<{ status: string; conversation_id: string | null; items: unknown }>(
      `SELECT status, conversation_id, items FROM ludy_crm.dy_action_bundle WHERE org_id = $1 AND id = $2`,
      [o.orgId, dupStageD1Res.value.id],
    );
    expect(dupD1Rows[0]).toEqual({
      status: 'dismissed',
      conversation_id: null,
      items: SENTINEL_ITEMS_OBJ,
    });
  });

  it('keeps minutesVersion parity across asked_aloud items and re-verifies version in-tx under lock against post-prefetch edits', async () => {
    const o = await setupOrg();
    const otherOrg = await setupOrg();
    const partyId = await o.party('Chị Thảo AskedAloud', 'thao-asked@khach.test');
    const dealAsked = await o.deal(partyId, 'Deal Meeting AskedAloud');
    const dealRace = await o.deal(partyId, 'Deal Meeting Prefetch Race');
    const mAsked = randomUUID();
    const mRace = randomUUID();
    const mAttendeeOnly = randomUUID();
    const mDraftOnly = randomUUID();
    const mExpiredRet = randomUUID();

    await rows(
      `INSERT INTO ludy_meetings.meeting (
         org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id,
         visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at,
         consent_notice_version, audio_retention_date, text_retention_date
       ) VALUES ($1, $2, 'Cuộc họp có mục asked_aloud', 'vi', now() - interval '3 hours', now() - interval '2 hours', 600, $3,
                 'org', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365),
                ($1, $4, 'Cuộc họp kiểm tra race prefetch', 'vi', now() - interval '2 hours', now() - interval '1 hour', 600, $3,
                 'org', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365),
                ($1, $5, 'Cuộc họp riêng người tham dự', 'vi', now() - interval '4 hours', now() - interval '3 hours', 600, $3,
                 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365),
                ($1, $6, 'Cuộc họp bản nháp', 'vi', now() - interval '5 hours', now() - interval '4 hours', 600, $3,
                 'org', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365),
                ($1, $7, 'Cuộc họp hết hạn lưu chữ', 'vi', now() - interval '6 hours', now() - interval '5 hours', 600, $3,
                 'org', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365)`,
      [o.orgId, mAsked, o.owner, mRace, mAttendeeOnly, mDraftOnly, mExpiredRet],
    );
    await rows(
      `INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, deal_id, created_by)
       VALUES ($1, $2, $3, $4), ($1, $5, $6, $4)`,
      [o.orgId, mAsked, dealAsked.id, o.owner, mRace, dealRace.id],
    );

    // Seed published minutes on mAsked (clean + asked_aloud action items), mAttendeeOnly, mExpiredRet, and draft-only on mDraftOnly.
    await o.exec(o.owner, 'meetings.summary.save', {
      meetingId: mAsked,
      summary: 'Thống nhất lộ trình triển khai gói SME.',
      decisions: ['Duyệt tiến độ tuần tới'],
    });
    await rows(
      `INSERT INTO ludy_meetings.action_item (
         org_id, id, meeting_id, title, who_drafted, when_drafted, transcript_seconds, stage, status, tainted, flags
       ) VALUES ($1, $2, $3, 'Gửi bảng báo giá chính thức', 'Mai', 'thứ năm', 10, 'draft', 'suggested', false, '[]'::jsonb),
                ($1, $4, $3, 'Nhắc nhở gọi lại xác nhận', 'Tuấn', 'thứ sáu', 25, 'draft', 'suggested', false, '["asked_aloud"]'::jsonb)`,
      [o.orgId, randomUUID(), mAsked, randomUUID()],
    );
    await o.exec(o.owner, 'meetings.result.publish', { meetingId: mAsked, confirmed: true });

    await o.exec(o.owner, 'meetings.summary.save', {
      meetingId: mAttendeeOnly,
      summary: 'Biên bản attendees-only bí mật.',
      decisions: [],
    });
    await o.exec(o.owner, 'meetings.result.publish', { meetingId: mAttendeeOnly, confirmed: true });

    await o.exec(o.owner, 'meetings.summary.save', {
      meetingId: mDraftOnly,
      summary: 'Biên bản chưa công bố.',
      decisions: [],
    });

    await o.exec(o.owner, 'meetings.summary.save', {
      meetingId: mExpiredRet,
      summary: 'Biên bản đã hết hạn retention.',
      decisions: [],
    });
    await o.exec(o.owner, 'meetings.result.publish', { meetingId: mExpiredRet, confirmed: true });
    await rows(
      `UPDATE ludy_meetings.meeting SET text_retention_date = ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 1) WHERE org_id = $1 AND id = $2`,
      [o.orgId, mExpiredRet],
    );

    const ctxAsked = await rt.query<{ publishedMeetings: Array<{ id: string; sourceSnapshotToken: string }> }>(
      'crm.mcp.deal_context',
      { dealId: dealAsked.id, meetingId: mAsked },
      { actor: o.engageActor, orgId: o.orgId },
    );
    expect(ctxAsked.publishedMeetings.length).toBe(1);
    const snapAsked = ctxAsked.publishedMeetings[0]!;
    const visibleAsked = await rt.query<{ visibleIds: string[]; versionsById?: Record<string, string> }>(
      'meetings.mcp.visible_ids',
      { meetingIds: [mAsked] },
      { actor: o.engageActor, orgId: o.orgId },
    );
    expect(visibleAsked.visibleIds).toEqual([mAsked]);
    const readCtxVersion = visibleAsked.versionsById?.[mAsked] ?? null;
    expect(readCtxVersion).toBeTruthy();

    // Verify org_minutes_version_sha256 works in mcp_engage_write (where table RLS hides meeting_result),
    // matches deal_context's sourceSnapshotToken & visible_ids minutesVersion across asked_aloud items,
    // and returns NULL for wrong org, entity-scoped le_scope, attendees-only, draft, expired retention,
    // meetings module switched off, member grant contexts, and user contexts.
    const engageGrantId = o.engageActor.mcp!.grantId;
    const memberGrantId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Member Reader', 'member.example.test', ARRAY['ludy.member.read']::text[], $5, now(), now() + interval '30 days', $3, 'member', $3)`,
      [o.orgId, memberGrantId, o.member, `client-${memberGrantId}`, `oauth-${memberGrantId}`],
    );

    const checkAppDefiner = async (
      setupFn: (c: pg.Client) => Promise<void>,
      targetOrg = o.orgId,
      targetMeeting = mAsked,
    ) => {
      const client = createDbClient({ connectionString: appUrl }, dbIds);
      await client.connect();
      try {
        await client.query('BEGIN');
        await setupFn(client);
        const resultRowsRes = await client.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM ludy_meetings.meeting_result WHERE org_id = $1 AND meeting_id = $2`,
          [targetOrg, targetMeeting],
        );
        const hashRes = await client.query<{ h: string | null }>(
          `SELECT pg_catalog.encode(ludy_meetings.org_minutes_version_sha256($1::uuid, $2::uuid), 'hex') AS h`,
          [targetOrg, targetMeeting],
        );
        await client.query('COMMIT');
        return { visibleResults: Number(resultRowsRes.rows[0]?.n ?? 0), hash: hashRes.rows[0]?.h ?? null };
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        await client.end();
      }
    };

    const enterEngageWrite = async (c: pg.Client) => {
      await c.query(`SELECT ludy_kernel.enter_mcp_company_write_context($1::uuid, $2::uuid, 'ludy.engage.write')`, [
        o.orgId,
        engageGrantId,
      ]);
    };

    const writeCtxRes = await checkAppDefiner(enterEngageWrite);
    expect(writeCtxRes.visibleResults).toBe(0);
    expect(writeCtxRes.hash).toBe(readCtxVersion);
    expect(
      computeMcpSourceSnapshotToken({
        orgId: o.orgId,
        sourceKind: 'meeting_published',
        scopeId: mAsked,
        canonicalVersion: writeCtxRes.hash!,
      }),
    ).toBe(snapAsked.sourceSnapshotToken);

    // Negative controls on org_minutes_version_sha256 under mcp_engage_write: cross-org, entity-scoped, attendees, draft, expired, module off.
    expect((await checkAppDefiner(enterEngageWrite, otherOrg.orgId, mAsked)).hash).toBeNull();
    expect((await checkAppDefiner(enterEngageWrite, o.orgId, mAttendeeOnly)).hash).toBeNull();
    expect((await checkAppDefiner(enterEngageWrite, o.orgId, mDraftOnly)).hash).toBeNull();
    expect((await checkAppDefiner(enterEngageWrite, o.orgId, mExpiredRet)).hash).toBeNull();

    const entityScopedRes = await inAdminTx(async (admin) => {
      const fakeEntity = randomUUID();
      await admin.query(`SELECT ludy_kernel.ctx_write($1::jsonb)`, [
        JSON.stringify({
          v: 1,
          org: o.orgId,
          actor: 'agent',
          user: null,
          role: 'owner',
          agent: engageGrantId,
          run: null,
          position: null,
          module: 'kernel',
          max_risk: 'R1',
          tainted: true,
          le_scope: [fakeEntity],
          flags: [],
          kind: 'mcp_engage_write',
          grantor: o.owner,
          scope: 'ludy.engage.write',
        }),
      ]);
      await admin.query('SET LOCAL ROLE ludy_tenant');
      const r = await admin.query<{ h: string | null }>(
        `SELECT pg_catalog.encode(ludy_meetings.org_minutes_version_sha256($1::uuid, $2::uuid), 'hex') AS h`,
        [o.orgId, mAsked],
      );
      return r.rows[0]?.h ?? null;
    });
    expect(entityScopedRes).toBeNull();

    await o.exec(o.owner, 'kernel.org.set_app', { module: 'meetings', enabled: false });
    try {
      expect((await checkAppDefiner(enterEngageWrite, o.orgId, mAsked)).hash).toBeNull();
    } finally {
      await o.exec(o.owner, 'kernel.org.set_app', { module: 'meetings', enabled: true });
    }

    await rows(`UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1`, [o.orgId]);
    try {
      const memberCtxRes = await checkAppDefiner(async (c) => {
        await c.query(`SELECT ludy_kernel.enter_mcp_member_context($1::uuid, $2::uuid)`, [o.orgId, memberGrantId]);
      });
      expect(memberCtxRes.hash).toBeNull();
    } finally {
      await rows(`UPDATE ludy_kernel.tenant SET mcp_member_grants = false WHERE org_id = $1`, [o.orgId]);
    }

    const userCtxRes = await checkAppDefiner(async (c) => {
      await enterUser(c, o.owner, o.orgId);
    });
    expect(userCtxRes.hash).toBeNull();

    const noCtxRes = await checkAppDefiner(async () => {});
    expect(noCtxRes.hash).toBeNull();

    const systemCtxHash = await inAdminTx(async (admin) => {
      await admin.query(`SELECT ludy_kernel.enter_system_context($1::uuid)`, [o.orgId]);
      await admin.query('SET LOCAL ROLE ludy_worker');
      const r = await admin.query<{ h: string | null }>(
        `SELECT pg_catalog.encode(ludy_meetings.org_minutes_version_sha256($1::uuid, $2::uuid), 'hex') AS h`,
        [o.orgId, mAsked],
      );
      return r.rows[0]?.h ?? null;
    });
    expect(systemCtxHash).toBeNull();

    const definerMeta = await rows<{
      secdef: boolean;
      config: string[] | null;
      pub_exec: boolean;
      auth_exec: boolean;
      prober_exec: boolean;
      reporter_exec: boolean;
    }>(
      `SELECT p.prosecdef AS secdef,
              p.proconfig AS config,
              pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE') AS pub_exec,
              pg_catalog.has_function_privilege($1, p.oid, 'EXECUTE') AS auth_exec,
              pg_catalog.has_function_privilege($2, p.oid, 'EXECUTE') AS prober_exec,
              pg_catalog.has_function_privilege($3, p.oid, 'EXECUTE') AS reporter_exec
       FROM pg_catalog.pg_proc p
       WHERE p.oid = 'ludy_meetings.org_minutes_version_sha256(uuid,uuid)'::regprocedure`,
      [
        dbIds ? dbIds.role('auth_reader') : 'ludy_auth_reader',
        dbIds ? dbIds.role('prober') : 'ludy_prober',
        dbIds ? dbIds.role('reporter') : 'ludy_reporter',
      ],
    );
    expect(definerMeta[0]).toEqual({
      secdef: true,
      config: ['search_path=pg_catalog, pg_temp'],
      pub_exec: false,
      auth_exec: false,
      prober_exec: false,
      reporter_exec: false,
    });

    // MCP stage succeeds with asked_aloud present, and list/find/export/approve all stay consistent (no false CONTENT_CHANGED).
    const stagedAsked = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: dealAsked.id,
        sourceKind: 'meeting_published',
        sourceId: mAsked,
        sourceSnapshotToken: snapAsked.sourceSnapshotToken,
        idempotencyKey: 'inv-asked-aloud-parity',
        dealNote: { summary: 'Asked-aloud parity thao-asked@khach.test', nextStep: 'Gửi bảng báo giá', dueOn: null },
      },
      { actor: o.engageActor, orgId: o.orgId },
    );
    const listAsked = await o.query<DyBundleListOutput>(o.member, 'crm.dy_bundle.list', { dealId: dealAsked.id });
    expect(listAsked.bundles.map((b) => b.id)).toEqual([stagedAsked.id]);

    const findAsked = await o.exec<{ matches: Array<{ column: string; rowId: string | null }> }>(
      o.admin,
      'kernel.personal_data.find',
      { value: 'thao-asked@khach.test' },
    );
    expect(findAsked.matches.filter((m) => m.column === 'ludy_crm.dy_action_bundle.items').map((m) => m.rowId)).toEqual([
      stagedAsked.id,
    ]);

    const askedExportLines: string[] = [];
    await worker.stream(
      'kernel.org.export.snapshot',
      { table: 'crm.dy_action_bundle' },
      { actor: { type: 'system', component: 'export.asked_aloud.test' }, orgId: o.orgId },
      async (batch) => {
        const b = batch as { table: string; lines: string[] };
        askedExportLines.push(...b.lines);
      },
    );
    const askedExportRow = askedExportLines
      .map((line) => JSON.parse(line) as { id: string; items: { dealNote?: { summary: string } } })
      .find((r) => r.id === stagedAsked.id);
    expect(askedExportRow?.items.dealNote?.summary).toBe('Asked-aloud parity thao-asked@khach.test');

    const approvedAsked = await o.exec<DyBundleApproveOutput>(o.member, 'crm.dy_bundle.approve', {
      bundleId: stagedAsked.id,
      applyItems: ['deal_note'],
    });
    expect(approvedAsked.bundle.status).toBe('applied');

    // Race check: mcpPrefetch runs before the write lock and caches V1; while blocked on meetings.dy_bundle SHARED lock,
    // an update republishes V1 -> V2; in-tx org_minutes_version_sha256 MUST detect V2 under lock and fail with 409 CONTENT_CHANGED.
    await o.exec(o.owner, 'meetings.summary.save', {
      meetingId: mRace,
      summary: 'Bản V1 trước khi bị sửa trong lúc race',
      decisions: ['Quyết định V1'],
    });
    await o.exec(o.owner, 'meetings.result.publish', { meetingId: mRace, confirmed: true });
    const v1RaceToken = await meetingSnapToken(o.orgId, o.engageActor, dealRace.id, mRace);

    let raceOutcome: Promise<{ ok: true } | { ok: false; error: unknown }> | null = null;
    await inAdminTx(async (admin) => {
      await admin.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))', [
        `meetings.dy_bundle:${o.orgId.toLowerCase()}:${mRace.toLowerCase()}`,
      ]);
      raceOutcome = rt
        .execute(
          'crm.mcp.dy_bundle_stage',
          {
            dealId: dealRace.id,
            sourceKind: 'meeting_published',
            sourceId: mRace,
            sourceSnapshotToken: v1RaceToken,
            idempotencyKey: 'inv-mcp-prefetch-repub-race',
            dealNote: { summary: 'V1 stale note must reject', nextStep: null, dueOn: null },
          },
          { actor: o.engageActor, orgId: o.orgId },
        )
        .then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ ok: false as const, error }),
        );
      await waitForLockQuery('%pg_advisory_xact_lock_shared%');
      await admin.query(
        `UPDATE ludy_meetings.meeting_result
            SET summary = '[đã xóa] Bản V2 mới', updated_at = updated_at + interval '1 second'
          WHERE org_id = $1 AND meeting_id = $2 AND stage = 'published'`,
        [o.orgId, mRace],
      );
    });
    const raceResult = await raceOutcome!;
    expect(raceResult.ok).toBe(false);
    if (!raceResult.ok) expect(raceResult.error).toMatchObject({ status: 409, code: 'CONTENT_CHANGED' });
    expect(
      (
        await rows<{ id: string }>(
          `SELECT id FROM ludy_crm.dy_action_bundle WHERE org_id = $1 AND idempotency_key LIKE '%inv-mcp-prefetch-repub-race'`,
          [o.orgId],
        )
      ).length,
    ).toBe(0);
  });
});
