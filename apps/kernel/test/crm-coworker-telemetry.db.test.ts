// SPDX-License-Identifier: AGPL-3.0-only
// Integration tests for zero-LLM, zero-PII AI coworker proposal telemetry on PostgreSQL 17 (#9315):
//   - Exact math for accept-as-is %, accept-with-edit %, dismiss/expired %, median time-to-action (percentile_cont),
//     and manual actions saved across Dy (sales: dy_action_bundle + MCP enrichment proposals), Uy (marketing),
//     and Ly (books: finance extraction proposals, distinguishing human edit vs system re-extraction).
//   - Bounded date windows (7d, 30d, 90d) excluding older decisions/expiries and manual non-AI proposals.
//   - Strict cross-org tenancy & RLS isolation (org_id + conversation RLS on deal_inbound bundles).
//   - Role visibility (owner/admin see full org scope including books; member/viewer see engage scope without books).
//   - Module enablement gates (apps_off disabling finance or marketing excludes those coworkers/modules cleanly).
//   - Zero LLM calls and zero customer PII in telemetry output.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  type CoworkerTelemetrySummary,
  type Deal,
  type PipelineStage,
} from '@ludy/kernel-contract';
import { Runtime, defineQuery, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const SAMPLE_BUNDLE_ITEMS = JSON.stringify({
  dealNote: { summary: 'Follow up with Nguyen Van Bi Mat on Q3 contract', nextStep: 'Send pricing table', dueOn: null },
  replyDraft: null,
  proposedTask: { title: 'Prepare revised proposal for Nguyen Van Bi Mat', description: null, dueOn: null },
});

suite('AI coworker proposal telemetry (crm.coworker_telemetry.summary, #9315)', () => {
  const dbName = `ludy_test_coworker_telemetry_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  const pools: pg.Pool[] = [];
  let appDb: Db;
  let rt: Runtime;

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const rows = <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) =>
    admin(async (c) => (await c.query<T>(text, params)).rows);

  const identity = (tag: string) =>
    upsertIdentity(appDb, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${tag}-${randomUUID().slice(0, 8)}@telemetry.test`,
      name: null,
    }) as Promise<string>;

  async function setupOrg(label: string) {
    const owner = await identity(`owner-${label}`);
    const { orgId } = await createOrg(rt, asUser(owner), `Telemetry ${label} ${randomUUID().slice(0, 6)}`);
    const adminUser = await identity(`admin-${label}`);
    const member = await identity(`member-${label}`);
    const viewer = await identity(`viewer-${label}`);
    await rows(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgId, adminUser, member, viewer],
    );

    const exec = <T>(userId: string, command: string, input: unknown) =>
      rt.execute<T>(command, input, { actor: asUser(userId), orgId });
    const query = <T>(userId: string, name: string, input: unknown) =>
      rt.query<T>(name, input, { actor: asUser(userId), orgId });

    await exec<PipelineStage[]>(owner, 'crm.pipeline.setup', {});
    const partyId = await rows<{ id: string }>(
      `INSERT INTO ludy_kernel.party (org_id, name, kind, email)
       VALUES ($1, $2, 'person', $3)
       RETURNING id`,
      [orgId, `Khách hàng Bí Mật ${label}`, `secret-${label}@customer.test`],
    ).then((r) => r[0]!.id);

    const deal = await exec<Deal>(owner, 'crm.deal.create', {
      partyId,
      title: `Hợp đồng mật ${label}`,
      amount: '50000000',
      expectedClose: null,
    });

    const leId = await rows<{ id: string }>(
      `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
      [orgId],
    ).then((r) => r[0]!.id);

    return {
      orgId,
      owner,
      admin: adminUser,
      member,
      viewer,
      partyId,
      dealId: deal.id,
      leId,
      exec,
      query,
    };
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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const u = new URL(adminUrl);
    u.username = 'ludy_app';
    u.password = 'test-app-pw';
    appUrl = u.toString();
    const appPool = createPool({ connectionString: appUrl, max: 4 });
    pools.push(appPool);
    appDb = createDb(appPool);

    const moduleInstallStubs = (['social', 'ads', 'email', 'finance', 'hr'] as const).map((mod) =>
      defineQuery({
        name: `${mod}._telemetry_test_installed`,
        input: z.object({}),
        access: ['owner'],
        handler: async () => ({ ok: true }),
      }),
    );

    rt = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...moduleInstallStubs],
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

  it('computes exact accept-as-is, accept-with-edit, dismiss %, median latency, saved actions, and bounded 7d/30d/90d windows with zero PII and zero LLM calls', async () => {
    const o = await setupOrg('math');
    const grantUy = randomUUID();
    const extractionEdited = randomUUID();
    const extractionReextracted = randomUUID();

    // 1. Dy (sales): dy_action_bundle rows inside 7d window.
    //    - applied as-is: 3 items saved, latency = 360s (6 min)
    //    - partially_applied with edit: 2 items saved, latency = 1800s (30 min)
    //    - dismissed: 0 saved
    //    - expired: 0 saved (expires_at 1 day ago)
    //    - pending: created 1 hour ago
    await rows(
      `INSERT INTO ludy_crm.dy_action_bundle (
         org_id, deal_id, party_id, source_kind, source_id, source_occurred_at,
         origin, coworker, tainted, status, applied_items, edited_before_approve,
         items, decided_by, decided_at, expires_at, created_at, updated_at
       ) VALUES
         ($1, $2, $3, 'meeting_published', $4, now() - interval '10 minutes',
          'builtin', 'sales', true, 'applied', ARRAY['deal_note', 'reply_draft', 'proposed_task']::text[], false,
          $5::jsonb, $6, now() - interval '4 minutes', now() + interval '14 days', now() - interval '9 minutes', now() - interval '4 minutes'),
         ($1, $2, $3, 'meeting_published', $7, now() - interval '40 minutes',
          'builtin', 'sales', true, 'partially_applied', ARRAY['deal_note', 'proposed_task']::text[], true,
          $5::jsonb, $6, now() - interval '10 minutes', now() + interval '14 days', now() - interval '39 minutes', now() - interval '10 minutes'),
         ($1, $2, $3, 'meeting_published', $8, now() - interval '3 days',
          'builtin', 'sales', true, 'dismissed', '{}'::text[], false,
          $5::jsonb, $6, now() - interval '2 days', now() + interval '11 days', now() - interval '3 days', now() - interval '2 days'),
         ($1, $2, $3, 'meeting_published', $9, now() - interval '16 days',
          'builtin', 'sales', true, 'expired', '{}'::text[], false,
          $5::jsonb, NULL, NULL, now() - interval '1 day', now() - interval '15 days', now() - interval '1 day'),
         ($1, $2, $3, 'meeting_published', $10, now() - interval '2 hours',
          'builtin', 'sales', true, 'pending', '{}'::text[], false,
          $5::jsonb, NULL, NULL, now() + interval '14 days', now() - interval '1 hour', now() - interval '1 hour')`,
      [
        o.orgId,
        o.dealId,
        o.partyId,
        randomUUID(),
        SAMPLE_BUNDLE_ITEMS,
        o.owner,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
      ],
    );

    // 1b. Dy (sales): additional dy_action_bundle rows in 30d (20d ago), 90d (60d ago), and out-of-range (120d ago).
    await rows(
      `INSERT INTO ludy_crm.dy_action_bundle (
         org_id, deal_id, party_id, source_kind, source_id, source_occurred_at,
         origin, coworker, tainted, status, applied_items, edited_before_approve,
         items, decided_by, decided_at, expires_at, created_at, updated_at
       ) VALUES
         ($1, $2, $3, 'meeting_published', $4, now() - interval '20 days' - interval '15 minutes',
          'builtin', 'sales', true, 'applied', ARRAY['deal_note']::text[], false,
          $5::jsonb, $6, now() - interval '20 days', now() - interval '6 days', now() - interval '20 days' - interval '14 minutes', now() - interval '20 days'),
         ($1, $2, $3, 'meeting_published', $7, now() - interval '60 days' - interval '20 minutes',
          'builtin', 'sales', true, 'dismissed', '{}'::text[], false,
          $5::jsonb, $6, now() - interval '60 days', now() - interval '46 days', now() - interval '60 days' - interval '19 minutes', now() - interval '60 days'),
         ($1, $2, $3, 'meeting_published', $8, now() - interval '120 days' - interval '10 minutes',
          'builtin', 'sales', true, 'applied', ARRAY['deal_note', 'proposed_task']::text[], false,
          $5::jsonb, $6, now() - interval '120 days', now() - interval '106 days', now() - interval '120 days' - interval '9 minutes', now() - interval '120 days')`,
      [o.orgId, o.dealId, o.partyId, randomUUID(), SAMPLE_BUNDLE_ITEMS, o.owner, randomUUID(), randomUUID()],
    );

    // 1c. Dy (sales): 1 MCP enrichment proposal (counted: accepted_as_is, latency = 600s, saved = 1)
    //     + 1 manual user-origin BYO enrichment proposal (MUST be excluded).
    await rows(
      `INSERT INTO ludy_crm.enrichment_external_proposal (
         org_id, party_id, source, source_label, field, proposed_value, tainted, actor_origin,
         status, created_by, decided_by, decided_at, created_at, updated_at
       ) VALUES
         ($1, $2, 'mcp_external', 'External AI', 'website', 'https://secret-math.test', true, 'mcp',
          'applied', $3, $3, now() - interval '10 minutes', now() - interval '20 minutes', now() - interval '10 minutes'),
         ($1, $2, 'byo_connector', 'Manual Connector', 'website', 'https://manual-ignored.test', true, 'user',
          'applied', $3, $3, now() - interval '5 minutes', now() - interval '6 minutes', now() - interval '5 minutes')`,
      [o.orgId, o.partyId, o.owner],
    );

    // 2. Uy (marketing): standing company MCP grant + 1 executed as-is (latency = 1200s), 1 rejected, 1 superseded expired (MUST be excluded).
    await rows(
      `INSERT INTO ludy_kernel.agent_grant (
         org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id,
         created_at, expires_at, created_by, kind, member_id, coworker
       ) VALUES (
         $1, $2, $3, $4, 'Claude Desktop', 'claude.ai', ARRAY['ludy.read', 'ludy.engage.write', 'ludy.ads.draft']::text[], $5,
         now(), now() + interval '30 days', $3, 'company', NULL, 'marketing'
       )`,
      [o.orgId, grantUy, o.owner, `client-${grantUy}`, `oauth-${grantUy}`],
    );
    const uyExecId = randomUUID();
    const uySupersededId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.proposal (
         org_id, id, kind, command, status, title, payload, revision,
         created_at, decided_by, decided_at, eligible_approvers, authors,
         tainted, requested_by_grant, mcp_client_name, mcp_client_host, mcp_coworker, legal_entity_id
       ) VALUES
         ($1, $2, 'social.post_submit', 'social.post.submit_approved', 'executed', 'Uy post draft', '{}'::jsonb, 1,
          now() - interval '25 minutes', $3, now() - interval '5 minutes', ARRAY[$3]::uuid[], '[{"type":"agent","id":"g1"}]'::jsonb,
          true, $4, 'Claude Desktop', 'claude.ai', 'marketing', $5),
         ($1, $6, 'ads.campaign_launch', 'ads.campaign.launch', 'rejected', 'Uy ad draft', '{}'::jsonb, 1,
          now() - interval '2 days' - interval '10 minutes', $3, now() - interval '2 days', ARRAY[$3]::uuid[], '[{"type":"agent","id":"g1"}]'::jsonb,
          true, $4, 'Claude Desktop', 'claude.ai', 'marketing', $5),
         ($1, $7, 'social.post_submit', 'social.post.submit_approved', 'expired', 'Uy superseded draft', '{}'::jsonb, 1,
          now() - interval '1 day', NULL, now() - interval '23 hours', ARRAY[$3]::uuid[], '[{"type":"agent","id":"g1"}]'::jsonb,
          true, $4, 'Claude Desktop', 'claude.ai', 'marketing', $5)`,
      [o.orgId, uyExecId, o.owner, grantUy, o.leId, randomUUID(), uySupersededId],
    );
    await rows(
      `UPDATE ludy_kernel.proposal SET superseded_by = $3 WHERE org_id = $1 AND id = $2`,
      [o.orgId, uySupersededId, uyExecId],
    );

    // 3. Ly (books):
    //    - 1 extraction proposal edited by human (revision = 2, user uploader in authors + 'proposal.edited' activity) -> accepted_with_edit, latency = 900s
    //    - 1 extraction proposal re-extracted by system only (revision = 2, user uploader in authors, NO 'proposal.edited' activity) -> accepted_as_is, latency = 300s
    //    - 1 manual human-authored finance proposal (no agent, no grant, no extraction) -> MUST be excluded
    const lyEditedId = randomUUID();
    const lyReextractedId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.proposal (
         org_id, id, kind, command, status, title, payload, revision,
         extraction_id, created_at, decided_by, decided_at, eligible_approvers, authors, legal_entity_id
       ) VALUES
         ($1, $2, 'finance.purchase', 'finance.purchase.record', 'executed', 'HD 001', '{}'::jsonb, 2,
          $3, now() - interval '20 minutes', $4, now() - interval '5 minutes', ARRAY[$4]::uuid[],
          jsonb_build_array(jsonb_build_object('type', 'system', 'id', 'extract'), jsonb_build_object('type', 'user', 'id', $4::text)), $5),
         ($1, $6, 'finance.purchase', 'finance.purchase.record', 'executed', 'HD 002', '{}'::jsonb, 2,
          $7, now() - interval '10 minutes', $4, now() - interval '5 minutes', ARRAY[$4]::uuid[],
          jsonb_build_array(jsonb_build_object('type', 'system', 'id', 'extract'), jsonb_build_object('type', 'user', 'id', $4::text)), $5),
         ($1, $8, 'finance.voucher', 'finance.voucher.record', 'executed', 'Manual voucher', '{}'::jsonb, 1,
          NULL, now() - interval '10 minutes', $4, now() - interval '5 minutes', ARRAY[$4]::uuid[],
          jsonb_build_array(jsonb_build_object('type', 'user', 'id', $4::text)), $5)`,
      [o.orgId, lyEditedId, extractionEdited, o.owner, o.leId, lyReextractedId, extractionReextracted, randomUUID()],
    );
    await rows(
      `INSERT INTO ludy_kernel.activity (org_id, record_type, record_id, kind, summary, actor_id, legal_entity_id)
       VALUES ($1, 'kernel.proposal', $2, 'proposal.edited', 'Chỉnh sửa (bản 2)', $3, $4)`,
      [o.orgId, lyEditedId, o.owner, o.leId],
    );

    // Query 7d window as owner.
    const res7d = await o.query<CoworkerTelemetrySummary>(o.owner, 'crm.coworker_telemetry.summary', { window: '7d' });
    expect(res7d.window).toBe('7d');
    expect(res7d.days).toBe(7);
    expect(res7d.scope).toBe('org');
    expect(res7d.enabledCoworkers).toEqual(['sales', 'marketing', 'books']);

    const dy7d = res7d.coworkers.find((c) => c.coworker === 'sales')!;
    // Dy 7d: 5 bundles (1 as-is, 1 edited, 1 dismissed, 1 expired, 1 pending) + 1 MCP enrichment (as-is) = 6 prepared, 5 decided.
    // Approved latencies: [360, 600, 1800] -> median = 600s (10.0m). Saved: 3 + 2 + 1 = 6.
    expect(dy7d).toMatchObject({
      coworker: 'sales',
      preparedCount: 6,
      pendingCount: 1,
      decidedCount: 5,
      acceptedAsIsCount: 2,
      acceptedWithEditCount: 1,
      dismissedCount: 1,
      expiredCount: 1,
      acceptAsIsPct: 40,
      acceptWithEditPct: 20,
      dismissPct: 40,
      medianTimeToActionSeconds: 600,
      medianTimeToActionMinutes: 10,
      manualActionsSaved: 6,
    });

    const uy7d = res7d.coworkers.find((c) => c.coworker === 'marketing')!;
    // Uy 7d: 1 as-is (1200s), 1 dismissed (superseded expired excluded) -> 2 prepared, 2 decided.
    expect(uy7d).toMatchObject({
      coworker: 'marketing',
      preparedCount: 2,
      pendingCount: 0,
      decidedCount: 2,
      acceptedAsIsCount: 1,
      acceptedWithEditCount: 0,
      dismissedCount: 1,
      expiredCount: 0,
      acceptAsIsPct: 50,
      acceptWithEditPct: 0,
      dismissPct: 50,
      medianTimeToActionSeconds: 1200,
      medianTimeToActionMinutes: 20,
      manualActionsSaved: 1,
    });

    const ly7d = res7d.coworkers.find((c) => c.coworker === 'books')!;
    // Ly 7d: 1 as-is (re-extracted system only, 300s), 1 edited (human edited, 900s), manual voucher excluded.
    // Median of [300, 900] = 600s (10.0m). Saved = 2.
    expect(ly7d).toMatchObject({
      coworker: 'books',
      preparedCount: 2,
      pendingCount: 0,
      decidedCount: 2,
      acceptedAsIsCount: 1,
      acceptedWithEditCount: 1,
      dismissedCount: 0,
      expiredCount: 0,
      acceptAsIsPct: 50,
      acceptWithEditPct: 50,
      dismissPct: 0,
      medianTimeToActionSeconds: 600,
      medianTimeToActionMinutes: 10,
      manualActionsSaved: 2,
    });

    // Overall 7d: prepared=10, pending=1, decided=9 (4 as-is, 2 edited, 2 dismissed, 1 expired), saved=9.
    // Approved latencies: [300, 360, 600, 900, 1200, 1800] -> median = (600 + 900) / 2 = 750s (12.5m).
    expect(res7d.overall).toMatchObject({
      preparedCount: 10,
      pendingCount: 1,
      decidedCount: 9,
      acceptedAsIsCount: 4,
      acceptedWithEditCount: 2,
      dismissedCount: 2,
      expiredCount: 1,
      acceptAsIsPct: 44.4,
      acceptWithEditPct: 22.2,
      dismissPct: 33.3,
      medianTimeToActionSeconds: 750,
      medianTimeToActionMinutes: 12.5,
      manualActionsSaved: 9,
    });

    // Verify 30d window picks up the 20d-old applied Dy bundle (+1 as-is, +1 saved) and excludes 60d & 120d rows.
    const res30d = await o.query<CoworkerTelemetrySummary>(o.owner, 'crm.coworker_telemetry.summary', { window: '30d' });
    expect(res30d.coworkers.find((c) => c.coworker === 'sales')?.decidedCount).toBe(6);
    expect(res30d.coworkers.find((c) => c.coworker === 'sales')?.manualActionsSaved).toBe(7);

    // Verify 90d window picks up the 60d-old dismissed Dy bundle (+1 dismissed) and still excludes the 120d-old row.
    const res90d = await o.query<CoworkerTelemetrySummary>(o.owner, 'crm.coworker_telemetry.summary', { window: '90d' });
    expect(res90d.coworkers.find((c) => c.coworker === 'sales')?.decidedCount).toBe(7);
    expect(res90d.coworkers.find((c) => c.coworker === 'sales')?.dismissedCount).toBe(2);
    expect(res90d.coworkers.find((c) => c.coworker === 'sales')?.manualActionsSaved).toBe(7);

    // Verify zero PII in serialized output and zero LLM calls recorded in org_usage.
    const serialized = JSON.stringify(res90d);
    expect(serialized).not.toContain('Nguyen Van Bi Mat');
    expect(serialized).not.toContain('Khách hàng Bí Mật');
    expect(serialized).not.toContain('secret-math');
    expect(serialized).not.toContain('Hợp đồng mật');
    expect(serialized).not.toContain('HD 001');
    const aiUsage = await rows<{ n: number }>(
      `SELECT count(*)::int AS n FROM ludy_kernel.org_usage WHERE org_id = $1 AND metric = 'ai_cost'`,
      [o.orgId],
    );
    expect(aiUsage[0]?.n).toBe(0);
  });

  it('enforces cross-org tenancy isolation, role visibility (owner/admin vs member/viewer), conversation RLS, and module enablement gates', async () => {
    const orgA = await setupOrg('isoA');
    const orgB = await setupOrg('isoB');

    // Seed Org A:
    //  - 1 meeting_published applied bundle (visible to all Org A members)
    //  - 1 deal_inbound applied bundle on a restricted email channel (hidden from Org A member/viewer via both channel_access and direct-read conversation RLS)
    //  - 1 Ly finance extraction proposal (visible only to Org A owner/admin when finance app is on)
    //  - 1 Uy social proposal (visible when social app is on)
    const restrictedChannelId = randomUUID();
    const allowedChannelId = randomUUID();
    const restrictedConvId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
       VALUES
         ($1, $2, 'email', $3, 'VIP Sales Inbox', $4),
         ($1, $5, 'facebook_page', $6, 'Public Page', $4)`,
      [orgA.orgId, restrictedChannelId, `vip-${orgA.orgId.slice(0, 8)}@orgA.test`, orgA.owner, allowedChannelId, `fb-${orgA.orgId.slice(0, 8)}`],
    );
    // Restrict member and viewer to allowedChannelId only so restrictedChannelId is hidden by channel_access RLS.
    await rows(
      `INSERT INTO ludy_kernel.channel_access (org_id, channel_connection_id, user_id, created_by)
       VALUES
         ($1, $2, $3, $5),
         ($1, $2, $4, $5)`,
      [orgA.orgId, allowedChannelId, orgA.member, orgA.viewer, orgA.owner],
    );
    await rows(
      `INSERT INTO ludy_kernel.conversation (
         org_id, id, channel_connection_id, external_thread_id, kind, party_id, status, last_message_at
       ) VALUES ($1, $2, $3, 'thread-vip-1', 'email', $4, 'new', now())`,
      [orgA.orgId, restrictedConvId, restrictedChannelId, orgA.partyId],
    );

    await rows(
      `INSERT INTO ludy_crm.dy_action_bundle (
         org_id, deal_id, party_id, conversation_id, source_kind, source_id, source_occurred_at,
         origin, coworker, tainted, status, applied_items, edited_before_approve,
         items, decided_by, decided_at, expires_at, created_at, updated_at
       ) VALUES
         ($1, $2, $3, NULL, 'meeting_published', $4, now() - interval '15 minutes',
          'builtin', 'sales', true, 'applied', ARRAY['deal_note']::text[], false,
          $5::jsonb, $6, now() - interval '5 minutes', now() + interval '14 days', now() - interval '14 minutes', now() - interval '5 minutes'),
         ($1, $2, $3, $7, 'deal_inbound', $8, now() - interval '20 minutes',
          'builtin', 'sales', true, 'applied', ARRAY['reply_draft', 'proposed_task']::text[], true,
          $5::jsonb, $6, now() - interval '2 minutes', now() + interval '14 days', now() - interval '19 minutes', now() - interval '2 minutes')`,
      [orgA.orgId, orgA.dealId, orgA.partyId, randomUUID(), SAMPLE_BUNDLE_ITEMS, orgA.owner, restrictedConvId, randomUUID()],
    );

    const grantA = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.agent_grant (
         org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id,
         created_at, expires_at, created_by, kind, member_id, coworker
       ) VALUES (
         $1, $2, $3, $4, 'Claude', 'claude.ai', ARRAY['ludy.read', 'ludy.engage.write']::text[], $5,
         now(), now() + interval '30 days', $3, 'company', NULL, 'marketing'
       )`,
      [orgA.orgId, grantA, orgA.owner, `client-${grantA}`, `oauth-${grantA}`],
    );
    await rows(
      `INSERT INTO ludy_kernel.proposal (
         org_id, id, kind, command, status, title, payload, revision,
         extraction_id, created_at, decided_by, decided_at, eligible_approvers, authors, legal_entity_id
       ) VALUES (
         $1, $2, 'finance.purchase', 'finance.purchase.record', 'executed', 'OrgA Invoice', '{}'::jsonb, 1,
         $3, now() - interval '12 minutes', $4, now() - interval '2 minutes', ARRAY[$4]::uuid[],
         '[{"type":"system","id":"extract"}]'::jsonb, $5
       )`,
      [orgA.orgId, randomUUID(), randomUUID(), orgA.owner, orgA.leId],
    );
    await rows(
      `INSERT INTO ludy_kernel.proposal (
         org_id, id, kind, command, status, title, payload, revision,
         created_at, decided_by, decided_at, eligible_approvers, authors,
         tainted, requested_by_grant, mcp_client_name, mcp_client_host, mcp_coworker, legal_entity_id
       ) VALUES (
         $1, $2, 'social.post_submit', 'social.post.submit_approved', 'executed', 'OrgA Social', '{}'::jsonb, 1,
         now() - interval '8 minutes', $3, now() - interval '2 minutes', ARRAY[$3]::uuid[], '[{"type":"agent","id":"gA"}]'::jsonb,
         true, $4, 'Claude', 'claude.ai', 'marketing', $5
       )`,
      [orgA.orgId, randomUUID(), orgA.owner, grantA, orgA.leId],
    );

    // Seed Org B with 3 decided bundles so cross-org leakage would immediately show up in Org A counts.
    for (let i = 0; i < 3; i += 1) {
      await rows(
        `INSERT INTO ludy_crm.dy_action_bundle (
           org_id, deal_id, party_id, source_kind, source_id, source_occurred_at,
           origin, coworker, tainted, status, applied_items, edited_before_approve,
           items, decided_by, decided_at, expires_at, created_at, updated_at
         ) VALUES (
           $1, $2, $3, 'meeting_published', $4, now() - interval '10 minutes',
           'builtin', 'sales', true, 'applied', ARRAY['deal_note']::text[], false,
           $5::jsonb, $6, now() - interval '5 minutes', now() + interval '14 days', now() - interval '9 minutes', now() - interval '5 minutes'
         )`,
        [orgB.orgId, orgB.dealId, orgB.partyId, randomUUID(), SAMPLE_BUNDLE_ITEMS, orgB.owner],
      );
    }

    // Owner and Admin in Org A see full org scope (2 Dy bundles, 1 Uy proposal, 1 Ly proposal = 4 total; zero Org B rows).
    const ownerA = await orgA.query<CoworkerTelemetrySummary>(orgA.owner, 'crm.coworker_telemetry.summary', { window: '30d' });
    const adminA = await orgA.query<CoworkerTelemetrySummary>(orgA.admin, 'crm.coworker_telemetry.summary', { window: '30d' });
    expect(ownerA.scope).toBe('org');
    expect(adminA.scope).toBe('org');
    expect(ownerA.enabledCoworkers).toEqual(['sales', 'marketing', 'books']);
    expect(ownerA.overall.decidedCount).toBe(4);
    expect(ownerA.coworkers.find((c) => c.coworker === 'sales')?.decidedCount).toBe(2);
    expect(ownerA.coworkers.find((c) => c.coworker === 'books')?.decidedCount).toBe(1);
    expect(adminA.overall.decidedCount).toBe(4);

    // Org B owner sees only Org B's 3 Dy bundles, zero Org A rows.
    const ownerB = await orgB.query<CoworkerTelemetrySummary>(orgB.owner, 'crm.coworker_telemetry.summary', { window: '30d' });
    expect(ownerB.overall.decidedCount).toBe(3);
    expect(ownerB.coworkers.find((c) => c.coworker === 'sales')?.decidedCount).toBe(3);
    expect(ownerB.coworkers.find((c) => c.coworker === 'marketing')?.decidedCount).toBe(0);
    expect(ownerB.coworkers.find((c) => c.coworker === 'books')?.decidedCount).toBe(0);

    // Member & Viewer in Org A:
    //  - scope === 'engage', books omitted from enabledCoworkers/coworkers/overall
    //  - restricted deal_inbound bundle is hidden by dy_action_bundle_read conversation RLS -> only 1 Dy bundle visible!
    const memberA = await orgA.query<CoworkerTelemetrySummary>(orgA.member, 'crm.coworker_telemetry.summary', { window: '30d' });
    const viewerA = await orgA.query<CoworkerTelemetrySummary>(orgA.viewer, 'crm.coworker_telemetry.summary', { window: '30d' });
    for (const res of [memberA, viewerA]) {
      expect(res.scope).toBe('engage');
      expect(res.enabledCoworkers).toEqual(['sales', 'marketing']);
      expect(res.coworkers.find((c) => c.coworker === 'books')).toBeUndefined();
      expect(res.coworkers.find((c) => c.coworker === 'sales')?.decidedCount).toBe(1);
      expect(res.coworkers.find((c) => c.coworker === 'marketing')?.decidedCount).toBe(1);
      expect(res.overall.decidedCount).toBe(2);
    }

    // Turning off finance removes Ly ('books') even for owner.
    await orgA.exec(orgA.owner, 'kernel.org.set_app', { module: 'finance', enabled: false });
    const noFinance = await orgA.query<CoworkerTelemetrySummary>(orgA.owner, 'crm.coworker_telemetry.summary', { window: '30d' });
    expect(noFinance.enabledCoworkers).toEqual(['sales', 'marketing']);
    expect(noFinance.coworkers.find((c) => c.coworker === 'books')).toBeUndefined();
    expect(noFinance.overall.decidedCount).toBe(3);

    // Turning off social excludes social.* proposals; turning off ads and email removes Uy ('marketing') completely.
    await orgA.exec(orgA.owner, 'kernel.org.set_app', { module: 'social', enabled: false });
    const noSocial = await orgA.query<CoworkerTelemetrySummary>(orgA.owner, 'crm.coworker_telemetry.summary', { window: '30d' });
    expect(noSocial.coworkers.find((c) => c.coworker === 'marketing')?.decidedCount).toBe(0);

    await orgA.exec(orgA.owner, 'kernel.org.set_app', { module: 'ads', enabled: false });
    await orgA.exec(orgA.owner, 'kernel.org.set_app', { module: 'email', enabled: false });
    const crmOnly = await orgA.query<CoworkerTelemetrySummary>(orgA.owner, 'crm.coworker_telemetry.summary', { window: '30d' });
    expect(crmOnly.enabledCoworkers).toEqual(['sales']);
    expect(crmOnly.coworkers.map((c) => c.coworker)).toEqual(['sales']);
    expect(crmOnly.overall.decidedCount).toBe(2);
  });
});
