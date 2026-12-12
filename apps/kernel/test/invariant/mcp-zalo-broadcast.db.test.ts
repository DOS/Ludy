// SPDX-License-Identifier: AGPL-3.0-only
// Zalo OA follower broadcast invariants (#8182, owner decision 2026-12-12):
// - `kernel.mcp.zalo_audience` (ludy.read, company grant owner/admin only): returns counts only (30d/90d/180d + optedOut)
//   plus cap/cooldown status; excludes unfollows, stop requests, manual opt-outs, and erased contacts; never returns
//   follower names, user IDs, or phone numbers; refuses member-bound grants and browser sessions with 403.
// - Signed Zalo OA `unfollow` webhooks are accepted & parked by `acceptZaloWebhook`, processed by `runConversationIntake`,
//   and exclude the unfollowed user from audience counts and sends.
// - `kernel.mcp.zalo_broadcast_draft_save` (ludy.social.draft, R1 internal): writes a tainted AI draft inside
//   `mcp_company_draft`; rejects non-social and archived social library media (`AGENT_FORBIDDEN` / `ZALO_BROADCAST_MEDIA_INVALID`).
// - Monthly VND cap defaults to 0.00 and enabling requires positive unit price + cap with fresh MFA; over-cap is refused
//   at proposal creation (`ludy_zalo_broadcast_send`), at approval, and again in `kernel.zalo.broadcast_send_begin`
//   against the exact recipient list and locked `approved_max_cost_vnd`.
// - Draft revision binding prevents silent edits after proposal creation (`ZALO_BROADCAST_REVISION_MISMATCH`).
// - 7-day cooldown per OA, exact decimal.js/NUMERIC arithmetic, single-send idempotency, audit rows hold only IDs,
//   audience count and VND cost (never body or follower PII), and cross-org RLS isolates all 3 tables.
// Part of the invariant suite; imports package code under test, never helpers from outside test/invariant/.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity, type ZaloBroadcastBeginResult } from '@ludy/kernel';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { runConversationIntake } from '../../src/conversations-worker.ts';
import { engageProposalTools } from '../../src/mcp-proposal-tools.ts';
import { acceptZaloWebhook } from '../../src/zalo-webhook.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const shaHex = (seed: string): string => createHash('sha256').update(seed, 'utf8').digest('hex');

suite('Zalo OA follower broadcast invariants (#8182)', () => {
  const dbName = `ludy_test_mcp_zalo_broadcast_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let orgA = '';
  let orgB = '';
  const pools: pg.Pool[] = [];
  let runtime: Runtime;
  let workerRuntime: Runtime;
  let workerDb: Db;
  const users = { ownerA: '', ownerB: '' };
  const grants = { readA: '', draftA: '', engageA: '', memberA: '', readB: '' };
  const conns = { zaloA1: '', zaloA2: '', zaloB1: '' };
  const files = { socialImgA: '', archivedImgA: '', uploadDocA: '' };

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  const browser = (userId: string, mfa = false): UserActor => ({
    type: 'user',
    userId,
    aal: mfa ? 'aal2' : 'aal1',
    ...(mfa ? { mfaAt: Math.floor(Date.now() / 1000) } : {}),
  });

  const grantActor = (userId: string, grantId: string, scopes: readonly string[], kind: 'company' | 'member' = 'company'): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Uy', scopes, kind },
  });

  const systemActor = { type: 'system' as const, component: 'zalo-broadcast-test' };

  async function seedFollower(
    orgId: string,
    connId: string,
    externalUserId: string,
    displayName: string,
    daysAgo: number,
    options: { erased?: boolean; inboundOnly?: boolean } = {},
  ): Promise<{ identityId: string; conversationId: string }> {
    const identityId = randomUUID();
    const conversationId = randomUUID();
    const erased = options.erased === true;
    const hasInbound = options.inboundOnly !== false;
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name, erased_at)
         VALUES ($1, $2, 'zalo_oa', $3, $4, CASE WHEN $5 THEN now() ELSE NULL END)`,
        [orgId, identityId, externalUserId, displayName, erased],
      );
      await c.query(
        `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, last_inbound_at, last_message_at)
         VALUES ($1, $2, $3, 'direct', $4, $5, CASE WHEN $7 THEN now() - make_interval(days => $6) ELSE NULL END, now() - make_interval(days => $6))`,
        [orgId, conversationId, connId, `zalo-thread-${externalUserId}`, identityId, daysAgo, hasInbound],
      );
    });
    return { identityId, conversationId };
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

    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds.roleName('ludy_app');
    appUrl.password = 'test-app-pw';
    const workerUrl = new URL(adminUrl);
    workerUrl.username = dbIds.roleName('ludy_worker');
    workerUrl.password = 'test-worker-pw';

    const appPool = createDbPool({ connectionString: appUrl.toString(), max: 4 }, dbIds);
    const workerPool = createDbPool({ connectionString: workerUrl.toString(), max: 4 }, dbIds);
    pools.push(appPool, workerPool);

    const db = createDb(appPool);
    workerDb = createDb(workerPool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: kernelCommands,
      queries: kernelQueries({ inboundDomain: 'in.test' }),
    });
    workerRuntime = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: kernelCommands,
      queries: kernelQueries({ inboundDomain: 'in.test' }),
    });

    users.ownerA = await upsertIdentity(db, { issuer: 'zalo-bc', subject: 'owner-a', email: 'owner-a@zalo-bc.test', name: 'Owner A' });
    users.ownerB = await upsertIdentity(db, { issuer: 'zalo-bc', subject: 'owner-b', email: 'owner-b@zalo-bc.test', name: 'Owner B' });
    orgA = (await createOrg(runtime, browser(users.ownerA), 'Shop A')).orgId;
    orgB = (await createOrg(runtime, browser(users.ownerB), 'Shop B')).orgId;

    conns.zaloA1 = randomUUID();
    conns.zaloA2 = randomUUID();
    conns.zaloB1 = randomUUID();
    files.socialImgA = randomUUID();
    files.archivedImgA = randomUUID();
    files.uploadDocA = randomUUID();

    await admin(async (c) => {
      for (const [org, id, ext, name, owner] of [
        [orgA, conns.zaloA1, '9000101', 'Shop A Main OA', users.ownerA],
        [orgA, conns.zaloA2, '9000102', 'Shop A Promo OA', users.ownerA],
        [orgB, conns.zaloB1, '9000201', 'Shop B OA', users.ownerB],
      ] as const) {
        await c.query(
          `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
           VALUES ($1, $2, 'zalo_oa', $3, $4, 'active', $5)`,
          [org, id, ext, name, owner],
        );
      }

      const grantSpecs: Array<[keyof typeof grants, string, string, string[], 'company' | 'member']> = [
        ['readA', orgA, users.ownerA, ['ludy.read'], 'company'],
        ['draftA', orgA, users.ownerA, ['ludy.read', 'ludy.social.draft'], 'company'],
        ['engageA', orgA, users.ownerA, ['ludy.read', 'ludy.social.draft', 'ludy.engage.write'], 'company'],
        ['memberA', orgA, users.ownerA, ['ludy.read'], 'member'],
        ['readB', orgB, users.ownerB, ['ludy.read'], 'company'],
      ];
      for (const [key, org, uid, scopes, kind] of grantSpecs) {
        const id = randomUUID();
        grants[key] = id;
        await c.query(
          `INSERT INTO ludy_kernel.agent_grant
             (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
           VALUES
             ($1, $2, $3, $4, 'Uy', 'uy.example', $5::text[], $6, now(), now() + interval '30 days', $3, $7, $8)`,
          [org, id, uid, `client-${id}`, scopes, `oauth-${id}`, kind, kind === 'member' ? uid : null],
        );
      }

      for (const [id, filename, mime, source] of [
        [files.socialImgA, 'banner-active.jpg', 'image/jpeg', 'social'],
        [files.archivedImgA, 'banner-archived.jpg', 'image/jpeg', 'social'],
        [files.uploadDocA, 'invoice.pdf', 'application/pdf', 'upload'],
      ] as const) {
        const digest = shaHex(id);
        await c.query(
          `INSERT INTO ludy_kernel.file (org_id, id, filename, content_type, size_bytes, sha256, storage_key, source, created_by)
           VALUES ($1, $2, $3, $4, 2048, $5, $6, $7, $8)`,
          [orgA, id, filename, mime, digest, `org/${orgA}/${digest}`, source, users.ownerA],
        );
      }
      await c.query(
        `INSERT INTO ludy_social.media_archive (org_id, file_id, archived_by) VALUES ($1, $2, $3)`,
        [orgA, files.archivedImgA, users.ownerA],
      );
    });

    // Seed followers on Shop A Main OA:
    // - f_recent_1 (5 days ago): eligible in 30/90/180
    // - f_recent_2 (20 days ago): eligible in 30/90/180
    // - f_mid_3 (60 days ago): eligible in 90/180
    // - f_old_4 (120 days ago): eligible in 180 only
    // - f_outbound_only (2 days ago, last_inbound_at NULL): excluded (OA-only outbound message)
    // - f_unfollow (10 days ago): will be opted out via signed Zalo unfollow webhook -> worker intake
    // - f_stop (12 days ago): will be opted out via stop_request
    // - f_erased (8 days ago): erased contact, always excluded
    await seedFollower(orgA, conns.zaloA1, 'zalo_f_recent_1', 'Secret Customer Alpha', 5);
    await seedFollower(orgA, conns.zaloA1, 'zalo_f_recent_2', 'Secret Customer Beta', 20);
    await seedFollower(orgA, conns.zaloA1, 'zalo_f_mid_3', 'Secret Customer Gamma', 60);
    await seedFollower(orgA, conns.zaloA1, 'zalo_f_old_4', 'Secret Customer Delta', 120);
    await seedFollower(orgA, conns.zaloA1, 'zalo_f_outbound_only', 'Secret Customer Outbound', 2, { inboundOnly: false });
    await seedFollower(orgA, conns.zaloA1, 'zalo_f_unfollow', 'Secret Customer Unfollow', 10);
    await seedFollower(orgA, conns.zaloA1, 'zalo_f_stop', 'Secret Customer Stop', 12);
    await seedFollower(orgA, conns.zaloA1, 'zalo_f_erased', 'Secret Customer Erased', 8, { erased: true });

    // Seed follower on Shop A Promo OA (for separate cooldown and cap testing)
    await seedFollower(orgA, conns.zaloA2, 'zalo_f_oa2_1', 'Promo Follower One', 3);

    // Seed follower on Shop B OA (for cross-org RLS test)
    await seedFollower(orgB, conns.zaloB1, 'zalo_f_b1', 'Org B Secret Follower', 4);

    // Exercise the full signed Zalo unfollow webhook -> parked notice -> worker intake -> opt-out pipeline.
    const nowMs = Date.now();
    const unfollowText = JSON.stringify({
      event_name: 'unfollow',
      oa_id: '9000101',
      follower: { id: 'zalo_f_unfollow' },
      timestamp: String(nowMs),
    });
    const webhookAppId = '990001';
    const webhookSecret = 'zalo-oa-webhook-secret';
    const sig = `mac=${createHash('sha256').update(webhookAppId + unfollowText + String(nowMs) + webhookSecret).digest('hex')}`;
    const webhookOutcome = await acceptZaloWebhook(
      runtime,
      { appId: webhookAppId, oaSecretKey: webhookSecret, now: () => nowMs },
      { signature: sig, body: new TextEncoder().encode(unfollowText) },
    );
    expect(webhookOutcome).toEqual({ status: 200, parked: true });
    await runConversationIntake({ workerDb, runtime: workerRuntime });

    await workerRuntime.execute(
      'kernel.zalo.broadcast_opt_out_record',
      { channelConnectionId: conns.zaloA1, externalUserId: 'zalo_f_stop', reason: 'stop_request' },
      { actor: systemActor, orgId: orgA },
    );
  }, 120_000);

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('returns counts only on kernel.mcp.zalo_audience, excluding unfollows/opt-outs/outbound-only/erased, and refuses member grants and browser sessions', async () => {
    const res = await runtime.query<{
      recencyDays: number;
      accounts: Array<{
        channelConnectionId: string;
        eligibleCount: number;
        optedOutCount: number;
        enabled: boolean;
        monthlyCapVnd: string;
        countsByRecency: { days30: number; days90: number; days180: number };
      }>;
    }>('kernel.mcp.zalo_audience', {}, { actor: grantActor(users.ownerA, grants.readA, ['ludy.read']), orgId: orgA });

    const serialized = JSON.stringify(res);
    // Zero follower PII, names, or external user IDs ever leave.
    expect(serialized).not.toContain('Secret Customer');
    expect(serialized).not.toContain('zalo_f_');
    expect(serialized).not.toContain('Shop B OA');

    const oa1 = res.accounts.find((a) => a.channelConnectionId === conns.zaloA1);
    expect(oa1).toMatchObject({
      enabled: false,
      monthlyCapVnd: '0.00',
      eligibleCount: 3, // f_recent_1, f_recent_2, f_mid_3 (excludes f_old_4, f_outbound_only, f_unfollow, f_stop, f_erased)
      optedOutCount: 2,
      countsByRecency: { days30: 2, days90: 3, days180: 4 },
    });

    // Member-bound grant holding ludy.read is refused with 403.
    await expect(
      runtime.query('kernel.mcp.zalo_audience', {}, { actor: grantActor(users.ownerA, grants.memberA, ['ludy.read'], 'member'), orgId: orgA }),
    ).rejects.toMatchObject({ status: 403 });

    // Browser session (no MCP grant) is refused with 403.
    await expect(
      runtime.query('kernel.mcp.zalo_audience', {}, { actor: browser(users.ownerA, true), orgId: orgA }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('enforces mcp_company_draft DB guard on kernel.mcp.zalo_broadcast_draft_save and blocks non-social/archived media', async () => {
    const uyDraft = grantActor(users.ownerA, grants.draftA, ['ludy.read', 'ludy.social.draft']);

    // Non-social file rejected.
    await expect(
      runtime.execute(
        'kernel.mcp.zalo_broadcast_draft_save',
        { channelConnectionId: conns.zaloA1, body: 'Hello followers', mediaFileId: files.uploadDocA },
        { actor: uyDraft, orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'ZALO_BROADCAST_MEDIA_INVALID' });

    // Archived social library image rejected for both MCP and human drafts.
    await expect(
      runtime.execute(
        'kernel.mcp.zalo_broadcast_draft_save',
        { channelConnectionId: conns.zaloA1, body: 'Hello followers', mediaFileId: files.archivedImgA },
        { actor: uyDraft, orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'ZALO_BROADCAST_MEDIA_INVALID' });
    await expect(
      runtime.execute(
        'kernel.zalo.broadcast_draft_save',
        { channelConnectionId: conns.zaloA1, body: 'Human archived image', mediaFileId: files.archivedImgA },
        { actor: browser(users.ownerA, true), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'ZALO_BROADCAST_MEDIA_INVALID' });

    // Valid active Social image + safe https button succeeds and stamps origin=ai, actor_origin=mcp, tainted=true, ai_grant_id.
    const saved = await runtime.execute<{
      broadcastId: string;
      revision: number;
    }>(
      'kernel.mcp.zalo_broadcast_draft_save',
      {
        channelConnectionId: conns.zaloA1,
        body: 'Weekend promo for loyal followers',
        mediaFileId: files.socialImgA,
        buttonLabel: 'Shop now',
        buttonUrl: 'https://shop-a.example.com/promo',
      },
      { actor: uyDraft, orgId: orgA },
    );
    expect(saved.revision).toBe(1);

    // Live count for that draft via ludy.read (mcp_company) returns 3 eligible followers.
    const est = await runtime.query<{ draftEstimate?: { eligibleCount: number } }>(
      'kernel.mcp.zalo_audience',
      { broadcastId: saved.broadcastId },
      { actor: uyDraft, orgId: orgA },
    );
    expect(est.draftEstimate?.eligibleCount).toBe(3);

    const row = await admin(async (c) => {
      const r = await c.query<{ origin: string; actor_origin: string; tainted: boolean; ai_grant_id: string | null; status: string }>(
        `SELECT origin, actor_origin, tainted, ai_grant_id, status FROM ludy_kernel.zalo_broadcast WHERE org_id = $1 AND id = $2`,
        [orgA, saved.broadcastId],
      );
      return r.rows[0];
    });
    expect(row).toEqual({
      origin: 'ai',
      actor_origin: 'mcp',
      tainted: true,
      ai_grant_id: grants.draftA,
      status: 'draft',
    });

    // Audit row must NEVER carry message body or follower PII.
    const auditRows = await admin(async (c) => {
      const r = await c.query<{ detail: Record<string, unknown> }>(
        `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.mcp.zalo_broadcast_draft_save'`,
        [orgA],
      );
      return r.rows;
    });
    expect(JSON.stringify(auditRows)).not.toContain('Weekend promo');
    expect(JSON.stringify(auditRows)).not.toContain('zalo_f_');
  });

  it('enforces default 0.00 cap, positive unit price, revision binding, approved max cost, over-cap refusal at proposal/approval/send, cooldown, and single-send', async () => {
    const uyEngage = grantActor(users.ownerA, grants.engageA, ['ludy.read', 'ludy.social.draft', 'ludy.engage.write']);
    const sendTool = engageProposalTools(runtime, uyEngage, orgA).find((t) => t.name === 'ludy_zalo_broadcast_send');
    expect(sendTool).toBeDefined();

    const draft1 = await runtime.execute<{ broadcastId: string; revision: number }>(
      'kernel.mcp.zalo_broadcast_draft_save',
      { channelConnectionId: conns.zaloA1, body: 'Cap test broadcast #1' },
      { actor: uyEngage, orgId: orgA },
    );

    // 1) Default cap is 0.00 (disabled): both MCP proposal creation and direct human send are refused.
    await expect(
      sendTool!.read({ broadcastId: draft1.broadcastId, revision: draft1.revision }),
    ).rejects.toMatchObject({ code: 'ZALO_BROADCAST_DISABLED' });
    await expect(
      runtime.execute('kernel.zalo.broadcast_send', { broadcastId: draft1.broadcastId, revision: draft1.revision }, { actor: browser(users.ownerA, true), orgId: orgA }),
    ).rejects.toMatchObject({ code: 'ZALO_BROADCAST_DISABLED' });

    // 2) Setting cap requires fresh MFA (aal1 refused), and enabling requires positive unit price > 0.
    await expect(
      runtime.execute(
        'kernel.zalo.broadcast_config_set',
        { channelConnectionId: conns.zaloA1, enabled: true, unitCostVnd: '150.50', monthlyCapVnd: '400.00', cooldownDays: 7 },
        { actor: browser(users.ownerA, false), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED' });
    await expect(
      runtime.execute(
        'kernel.zalo.broadcast_config_set',
        { channelConnectionId: conns.zaloA1, enabled: true, unitCostVnd: '0.00', monthlyCapVnd: '400.00', cooldownDays: 7 },
        { actor: browser(users.ownerA, true), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'ZALO_BROADCAST_UNIT_COST_ZERO' });

    // Owner sets unit price 150.50 VND and monthly cap 400.00 VND (3 eligible followers => 451.50 VND > 400.00 cap).
    await runtime.execute(
      'kernel.zalo.broadcast_config_set',
      { channelConnectionId: conns.zaloA1, enabled: true, unitCostVnd: '150.50', monthlyCapVnd: '400.00', cooldownDays: 7 },
      { actor: browser(users.ownerA, true), orgId: orgA },
    );

    // Over-cap refused AT PROPOSAL CREATION via MCP tool (451.50 > 400.00).
    await expect(
      sendTool!.read({ broadcastId: draft1.broadcastId, revision: draft1.revision }),
    ).rejects.toMatchObject({ code: 'ZALO_BROADCAST_CAP_EXCEEDED' });

    // 3) Owner raises monthly cap to 500.00 VND -> proposal creation succeeds.
    await runtime.execute(
      'kernel.zalo.broadcast_config_set',
      { channelConnectionId: conns.zaloA1, enabled: true, unitCostVnd: '150.50', monthlyCapVnd: '500.00', cooldownDays: 7 },
      { actor: browser(users.ownerA, true), orgId: orgA },
    );
    const proposed = (await sendTool!.read({ broadcastId: draft1.broadcastId, revision: draft1.revision })) as {
      proposalId: string;
      status: string;
    };
    expect(proposed.status).toBe('pending');

    // Server-owned approval card reads text, audience count, and exact VND cost (451.50 VND) from DB.
    const card = await runtime.query<{ engage: { about: Array<{ label: string; value: string }> } | null }>(
      'kernel.inbox.get',
      { id: proposed.proposalId },
      { actor: browser(users.ownerA, true), orgId: orgA },
    );
    expect(card.engage?.about).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: 'zaloBroadcastText', value: 'Cap test broadcast #1' }),
        expect.objectContaining({ label: 'zaloBroadcastAudience', value: '3 (90d)' }),
        expect.objectContaining({ label: 'zaloBroadcastCost', value: '451.50 VND' }),
        expect.objectContaining({ label: 'zaloBroadcastCap', value: '500.00 VND' }),
      ]),
    );

    // 4) Editing a draft after a proposal is created causes stale-revision refusal on approval.
    const edited = await runtime.execute<{ broadcastId: string; revision: number }>(
      'kernel.zalo.broadcast_draft_save',
      { broadcastId: draft1.broadcastId, channelConnectionId: conns.zaloA1, body: 'Cap test broadcast #1 edited' },
      { actor: browser(users.ownerA, true), orgId: orgA },
    );
    expect(edited.revision).toBe(2);
    await expect(
      runtime.execute('kernel.proposal.approve', { id: proposed.proposalId, revision: 1 }, { actor: browser(users.ownerA, true), orgId: orgA }),
    ).rejects.toMatchObject({ code: 'ZALO_BROADCAST_REVISION_MISMATCH' });

    // Create a fresh proposal at revision 2.
    const proposed2 = (await sendTool!.read({ broadcastId: draft1.broadcastId, revision: edited.revision })) as {
      proposalId: string;
      status: string;
    };

    // 5) Lowering cap to 400.00 BEFORE approving refuses approval with ZALO_BROADCAST_CAP_EXCEEDED.
    await runtime.execute(
      'kernel.zalo.broadcast_config_set',
      { channelConnectionId: conns.zaloA1, enabled: true, unitCostVnd: '150.50', monthlyCapVnd: '400.00', cooldownDays: 7 },
      { actor: browser(users.ownerA, true), orgId: orgA },
    );
    await expect(
      runtime.execute('kernel.proposal.approve', { id: proposed2.proposalId, revision: 1 }, { actor: browser(users.ownerA, true), orgId: orgA }),
    ).rejects.toMatchObject({ code: 'ZALO_BROADCAST_CAP_EXCEEDED' });

    // Raise cap back to 900.00 -> approval queues the broadcast locking approved_max_cost_vnd = 451.50.
    await runtime.execute(
      'kernel.zalo.broadcast_config_set',
      { channelConnectionId: conns.zaloA1, enabled: true, unitCostVnd: '150.50', monthlyCapVnd: '900.00', cooldownDays: 7 },
      { actor: browser(users.ownerA, true), orgId: orgA },
    );
    await runtime.execute('kernel.proposal.approve', { id: proposed2.proposalId, revision: 1 }, { actor: browser(users.ownerA, true), orgId: orgA });

    // 6) Even though monthly cap is 900.00, adding a new follower raises cost to 602.00 > approved 451.50 -> worker refuses!
    await seedFollower(orgA, conns.zaloA1, 'zalo_f_new_after_approve', 'Late Follower', 1);
    const blockedByApprovedMax = await workerRuntime.execute<ZaloBroadcastBeginResult>(
      'kernel.zalo.broadcast_send_begin',
      { broadcastId: draft1.broadcastId },
      { actor: systemActor, orgId: orgA },
    );
    expect(blockedByApprovedMax).toEqual({ proceed: false, reason: 'ZALO_BROADCAST_COST_INCREASED' });

    // 7) On OA2, approve and execute a clean send end-to-end, then verify 7-day cooldown & single-send idempotency.
    await runtime.execute(
      'kernel.zalo.broadcast_config_set',
      { channelConnectionId: conns.zaloA2, enabled: true, unitCostVnd: '200.00', monthlyCapVnd: '1000.00', cooldownDays: 7 },
      { actor: browser(users.ownerA, true), orgId: orgA },
    );
    const draft2 = await runtime.execute<{ broadcastId: string; revision: number }>(
      'kernel.zalo.broadcast_draft_save',
      { channelConnectionId: conns.zaloA2, body: 'Direct human send on OA2' },
      { actor: browser(users.ownerA, true), orgId: orgA },
    );
    const queued2 = await runtime.execute<{ status: string; estimatedCostVnd: string }>(
      'kernel.zalo.broadcast_send',
      { broadcastId: draft2.broadcastId, revision: draft2.revision },
      { actor: browser(users.ownerA, true), orgId: orgA },
    );
    expect(queued2).toMatchObject({ status: 'queued', estimatedCostVnd: '200.00' });

    const begun = await workerRuntime.execute<ZaloBroadcastBeginResult>(
      'kernel.zalo.broadcast_send_begin',
      { broadcastId: draft2.broadcastId },
      { actor: systemActor, orgId: orgA },
    );
    expect(begun.proceed).toBe(true);
    if (begun.proceed) {
      expect(begun.recipientUserIds).toEqual(['zalo_f_oa2_1']);
      expect(begun.estimatedCostVnd).toBe('200.00');
    }
    // Second begin returns proceed: false (single-send idempotency).
    expect(
      await workerRuntime.execute<ZaloBroadcastBeginResult>('kernel.zalo.broadcast_send_begin', { broadcastId: draft2.broadcastId }, { actor: systemActor, orgId: orgA }),
    ).toEqual({ proceed: false, reason: 'NOT_QUEUED' });

    await workerRuntime.execute(
      'kernel.zalo.broadcast_send_settle',
      { broadcastId: draft2.broadcastId, status: 'sent', externalBroadcastId: 'zalo_bc_msg_1', sentCount: 1, failedCount: 0 },
      { actor: systemActor, orgId: orgA },
    );

    // 7-day cooldown blocks a second broadcast on OA2 immediately.
    const draft3 = await runtime.execute<{ broadcastId: string; revision: number }>(
      'kernel.zalo.broadcast_draft_save',
      { channelConnectionId: conns.zaloA2, body: 'Too soon on OA2' },
      { actor: browser(users.ownerA, true), orgId: orgA },
    );
    await expect(
      runtime.execute('kernel.zalo.broadcast_send', { broadcastId: draft3.broadcastId, revision: draft3.revision }, { actor: browser(users.ownerA, true), orgId: orgA }),
    ).rejects.toMatchObject({ code: 'ZALO_BROADCAST_COOLDOWN' });

    // Audit rows for send / begin / settle hold only IDs, counts, and cost; never body or follower IDs.
    const sendAudits = await admin(async (c) => {
      const r = await c.query<{ command: string; detail: Record<string, unknown> }>(
        `SELECT command, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command LIKE 'kernel.zalo.broadcast_%'`,
        [orgA],
      );
      return r.rows;
    });
    const dump = JSON.stringify(sendAudits);
    expect(dump).not.toContain('Direct human send');
    expect(dump).not.toContain('Cap test broadcast');
    expect(dump).not.toContain('zalo_f_');
  });

  it('isolates broadcasts and configs across organizations (RLS)', async () => {
    const overviewB = await runtime.query<{ accounts: Array<{ channelConnectionId: string }>; broadcasts: Array<{ id: string }> }>(
      'kernel.zalo.broadcast_overview',
      {},
      { actor: browser(users.ownerB, true), orgId: orgB },
    );
    expect(overviewB.accounts.map((a) => a.channelConnectionId)).toEqual([conns.zaloB1]);
    expect(overviewB.broadcasts).toEqual([]);
  });
});
